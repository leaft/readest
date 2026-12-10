// The user's own speech services (OpenAI, Kokoro-FastAPI, SiliconFlow,
// LocalAI, Xiaomi MiMo, MiniMax, ...) as one SpeechProvider. OpenAI-compatible
// services use POST {baseUrl}/audio/speech. OpenAI Realtime, Xiaomi MiMo and
// MiniMax use their native APIs with the user's key. Every service lives
// behind this one provider; a voice id is `<service id>:<voice>`, so a request
// routes to the service the picked voice belongs to. These APIs return no word
// timings, so highlighting stays at sentence granularity.

import { getAIFetch } from '@/services/ai/utils/httpFetch';
import { offlineConcurrency, pauseSpeechRequests, runSpeechRequest } from './speechRateLimit';
import { type CustomTTSService, readSynthesisLimit } from '@/types/customTTS';
import { joinSpeechAudio, splitPcmWav } from './speechPcm';
import { MULTILINGUAL_LANG, type TTSVoice, type TTSVoicesGroup } from '../types';
import {
  decodeMiniMaxSpeech,
  getMiniMaxSpeechCuts,
  MINIMAX_TTS_VOICES,
  miniMaxSpeechBody,
  miniMaxSpeechEndpoint,
} from './miniMax';
import {
  isOpenAIRealtimeModel,
  OPENAI_REALTIME_VOICES,
  realtimeEndpoint,
  synthesizeOpenAIRealtime,
} from './openaiRealtime';
import {
  type SpeechProvider,
  type DownloadSynthesisOptions,
  type PrefetchOptions,
  MINIMAX_SUBTITLE_ALIGNMENT_FAILED,
  type SpeechDownloadSentence,
  type SpeechDownloadClip,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisResult,
} from './types';

export const CUSTOM_TTS_PROVIDER_ID = 'custom-tts';

export const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
];

// How long a service gets to list its voices before the standard names stand in.
const VOICE_LIST_TIMEOUT_MS = 5000;

// Xiaomi MiMo has no /audio/voices endpoint; its preset voices are fixed.
// https://github.com/XiaomiMiMo/MiMo-Skills/tree/main/skills/mimo-v2-5-tts
const MIMO_VOICES: ListedVoice[] = [
  ...['冰糖', '茉莉', '苏打', '白桦'].map((name) => ({ name, lang: 'zh-CN' })),
  ...['Mia', 'Chloe', 'Milo', 'Dean'].map((name) => ({ name, lang: 'en-US' })),
];

// MiMo serves speech only from chat completions, so any service on its host
// (whatever the model) uses them; a proxy elsewhere keeps the OpenAI route.
export const isMiMoService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)xiaomimimo\.com$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

export const usesOpenAIRealtime = (service: Pick<CustomTTSService, 'baseUrl' | 'model'>): boolean =>
  isOpenAIRealtimeModel(service.model) &&
  !isMiMoService(service) &&
  !miniMaxSpeechEndpoint(service);

// Statuses that no later request can get past (bad key, wrong URL or model).
const FATAL_STATUSES = new Set([401, 403, 404]);
// Statuses worth retrying; any other 4xx is about this sentence.
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429]);

export const customVoiceId = (serviceId: string, voice: string) => `${serviceId}:${voice}`;

// A base URL pasted with the endpoint on it (`…/v1/audio/speech`) works too.
const endpoint = (service: CustomTTSService, path: string) =>
  `${service.baseUrl.replace(/(\/audio\/(speech|voices))?\/*$/, '')}${path}`;

// Native providers resolve their own endpoints from the configured service.
export const speechEndpoint = (service: CustomTTSService): string => {
  if (isMiMoService(service)) return new URL('/v1/chat/completions', service.baseUrl).href;
  if (usesOpenAIRealtime(service)) return realtimeEndpoint(service).href;
  return miniMaxSpeechEndpoint(service)?.href ?? endpoint(service, '/audio/speech');
};

const authHeaders = (service: CustomTTSService): Record<string, string> =>
  service.apiKey ? { Authorization: `Bearer ${service.apiKey}` } : {};

interface ListedVoice {
  /** The voice sent to the service. */
  name: string;
  lang?: string;
  /** What the picker shows, when the service names the voice apart from its id. */
  label?: string;
}

// Kokoro names a voice by language and gender (`zf_xiaobei`: Mandarin, female).
const KOKORO_LANGS: Record<string, string> = {
  a: 'en-US',
  b: 'en-GB',
  e: 'es-ES',
  f: 'fr-FR',
  h: 'hi-IN',
  i: 'it-IT',
  j: 'ja-JP',
  p: 'pt-BR',
  z: 'zh-CN',
};

// A Kokoro name's gender letter; other services do not say.
const voiceGender = ({ name }: ListedVoice): TTSVoice['gender'] => {
  const letter = name.match(/^[a-z]([fm])_/)?.[1];
  return letter ? (letter === 'f' ? 'female' : 'male') : undefined;
};

// A voice's language: the one the service states, else the one a Kokoro name
// carries, else any (OpenAI's voices speak every language).
const voiceLang = ({ name, lang }: ListedVoice): string =>
  lang ?? (/^[a-z][fm]_/.test(name) ? KOKORO_LANGS[name[0]!] : undefined) ?? MULTILINGUAL_LANG;

// `{ voices: [...] }` of names (Kokoro-FastAPI) or of `{ id, name, lang }`
// objects (`language` also read). An object's id is spoken with, its name shown.
const parseVoiceList = (body: unknown): ListedVoice[] => {
  const list = (body as { voices?: unknown } | null)?.voices;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ name: item }];
    const { id, name, lang, language } = (item ?? {}) as Record<string, unknown>;
    const voice = typeof id === 'string' ? id : typeof name === 'string' ? name : null;
    if (!voice) return [];
    const stated = typeof lang === 'string' ? lang : typeof language === 'string' ? language : '';
    const label = typeof name === 'string' && name.trim() ? name.trim() : undefined;
    return [{ name: voice, ...(stated && { lang: stated }), ...(label && { label }) }];
  });
};

const STANDARD_VOICES: ListedVoice[] = OPENAI_TTS_VOICES.map((name) => ({ name }));

// GET {baseUrl}/audio/voices. OpenAI itself has no such endpoint, so a service
// without one (404, 405) or that answers without a list gets its standard
// voices. Null when the request failed (timed out, unreachable, busy, rate
// limited, not JSON): the list is unknown.
const requestVoiceList = async (service: CustomTTSService): Promise<ListedVoice[] | null> => {
  // A timer rather than AbortSignal.timeout: tauriFetch rejects unhandled when
  // a finished request is aborted.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_LIST_TIMEOUT_MS);
  try {
    const res = await getAIFetch()(endpoint(service, '/audio/voices'), {
      headers: authHeaders(service),
      signal: controller.signal,
    });
    if (!res.ok) return res.status === 404 || res.status === 405 ? STANDARD_VOICES : null;
    const voices = parseVoiceList(await res.json());
    return voices.length ? voices : STANDARD_VOICES;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

// The list each service last gave on this device, so a failed request still
// offers that service's own voices, the reader's choice among them, rather
// than OpenAI's (#7974).
const SAVED_VOICES_KEY = 'readest-custom-tts-voices';
type SavedVoices = Record<string, { baseUrl: string; voices: ListedVoice[] }>;

const readSavedVoices = (): SavedVoices => {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VOICES_KEY) ?? '{}') as SavedVoices;
  } catch {
    return {};
  }
};

const savedVoices = (service: CustomTTSService): ListedVoice[] | null => {
  const saved = readSavedVoices()[service.id];
  return saved?.baseUrl === service.baseUrl ? saved.voices : null;
};

const saveVoices = (service: CustomTTSService, voices: ListedVoice[]) => {
  try {
    const saved = readSavedVoices();
    saved[service.id] = { baseUrl: service.baseUrl, voices };
    localStorage.setItem(SAVED_VOICES_KEY, JSON.stringify(saved));
  } catch {
    // No storage here: the list just isn't remembered.
  }
};

// MiMo chat completions wraps the generated MP3 in a Base64 audio.data field.
const decodeMiMoAudio = async (res: Response): Promise<ArrayBuffer> => {
  const body = (await res.json()) as {
    choices?: { message?: { audio?: { data?: unknown } } }[];
  };
  const data = body.choices?.[0]?.message?.audio?.data;
  const binary = atob(typeof data === 'string' ? data : '');
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (!bytes.length) throw new Error('MiMo returned no audio data');
  return bytes.buffer;
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const fourCC = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

const isWav = (bytes: Uint8Array) =>
  bytes.length >= 12 && fourCC(bytes, 0) === 'RIFF' && fourCC(bytes, 8) === 'WAVE';

// Some proxies (LiteLLM with Gemini TTS) take a service's whole WAV file for
// raw PCM and wrap it in a WAV of their own. Players then read the inner
// header and whatever follows its audio (Gemini's C2PA provenance manifest)
// as samples: a click before every sentence and static after it. The inner
// file is the service's own and intact, so it is the one to play.
const unwrapNestedWav = (audio: ArrayBuffer): ArrayBuffer => {
  const bytes = new Uint8Array(audio);
  if (!isWav(bytes)) return audio;
  const view = new DataView(audio);
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (fourCC(bytes, at) === 'data') {
      const inner = bytes.subarray(start, start + size);
      if (!isWav(inner)) return audio;
      const innerLength = 8 + new DataView(inner.buffer, inner.byteOffset).getUint32(4, true);
      return inner.slice(0, innerLength).buffer;
    }
    at = start + size + (size & 1);
  }
  return audio;
};

const maxSpeechCharacters = (service: CustomTTSService): number | undefined => {
  const limit = readSynthesisLimit(service.maxSynthesisCharacters);
  return limit && miniMaxSpeechEndpoint(service) ? Math.min(limit, 9999) : limit;
};

const splitSpeechText = (text: string, limit: number): string[] => {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let start = 0; start < characters.length; ) {
    let end = Math.min(start + limit, characters.length);
    if (end < characters.length) {
      const midpoint = start + Math.ceil(limit / 2);
      let boundary = end;
      while (boundary > midpoint && !/[\s\p{P}]/u.test(characters[boundary - 1]!)) boundary--;
      if (boundary > midpoint) end = boundary;
    }
    parts.push(characters.slice(start, end).join(''));
    start = end;
  }
  return parts;
};

export class OpenAICompatibleSpeechProvider implements SpeechProvider {
  readonly id = CUSTOM_TTS_PROVIDER_ID;
  readonly label = 'Custom TTS';
  readonly cacheable = true;

  // `getServices`: the enabled services, read on every call so edits apply
  // without restarting Read Aloud. `isAllowed`: the premium gate.
  constructor(
    readonly getServices: () => CustomTTSService[],
    private readonly isAllowed: () => Promise<boolean>,
  ) {}

  async init(): Promise<boolean> {
    return this.getServices().length > 0 && (await this.isAllowed());
  }

  // Each service's list once known in this session. A service whose request
  // failed with no list saved is asked again on the next call (the voice list
  // opening), so a timeout as Read Aloud starts doesn't leave OpenAI's voices
  // standing in for the whole session.
  #lists = new Map<string, ListedVoice[]>();

  // The voices a service offers: the names typed for it, else the list it gives.
  async #serviceVoices(service: CustomTTSService): Promise<ListedVoice[]> {
    const typed = service.voices?.split(',').flatMap((name) => name.trim() || []);
    if (typed?.length) return typed.map((name) => ({ name }));
    if (isMiMoService(service)) return MIMO_VOICES;
    if (miniMaxSpeechEndpoint(service)) {
      return MINIMAX_TTS_VOICES.map((name) => ({ name, lang: 'zh-CN' }));
    }
    if (usesOpenAIRealtime(service)) return OPENAI_REALTIME_VOICES.map((name) => ({ name }));
    const key = `${service.id} ${service.baseUrl}`;
    const known = this.#lists.get(key);
    if (known) return known;
    const listed = await requestVoiceList(service);
    if (listed) saveVoices(service, listed);
    const voices = listed ?? savedVoices(service);
    if (!voices) return STANDARD_VOICES;
    this.#lists.set(key, voices);
    return voices;
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    if (!(await this.init())) return [];
    const services = this.getServices();
    const lists = await Promise.all(services.map((service) => this.#serviceVoices(service)));
    return services.flatMap((service, i) =>
      lists[i]!.map((voice) => {
        const gender = voiceGender(voice);
        return {
          id: customVoiceId(service.id, voice.name),
          name: voice.label ?? voice.name,
          literalName: true,
          lang: voiceLang(voice),
          ...(gender && { gender }),
        };
      }),
    );
  }

  groupVoices(voices: TTSVoice[]): Omit<TTSVoicesGroup, 'disabled'>[] {
    return this.getServices().map((service) => ({
      id: `${this.id}:${service.id}`,
      name: service.name,
      literalName: true,
      voices: voices.filter((voice) => voice.id.startsWith(`${service.id}:`)),
    }));
  }

  #cacheScope(service?: CustomTTSService, baseUrl = service?.baseUrl): string {
    // Existing MP3 downloads used the same scope for MP3 and default.
    const format = service && !usesOpenAIRealtime(service) ? service.responseFormat : undefined;
    return JSON.stringify([
      baseUrl,
      service?.model,
      service?.instructions,
      ...(format && format !== 'mp3' ? [format] : []),
    ]);
  }

  cacheScope(req: SpeechSynthesisRequest): string {
    const service = this.#resolve(req.voice)?.service;
    const endpoint = service && miniMaxSpeechEndpoint(service);
    // Keep the preset /v1 identity for existing downloads and normalize
    // alternate paths that send the same request to the same endpoint.
    return this.#cacheScope(
      service,
      endpoint ? `${endpoint.origin}/v1${endpoint.search}` : undefined,
    );
  }

  legacyCacheScopes(req: SpeechSynthesisRequest): string[] {
    const service = this.#resolve(req.voice)?.service;
    const endpoint = service && miniMaxSpeechEndpoint(service);
    if (!endpoint || !service) return [];
    const urls = ['', '/', '/v1/', '/v1/t2a_v2', '/v1/t2a_v2/'].map(
      (path) => `${endpoint.origin}${path}${endpoint.search}`,
    );
    return [...new Set([service.baseUrl, ...urls])].map((url) => this.#cacheScope(service, url));
  }

  async synthesize(
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): Promise<SpeechSynthesisResult> {
    const resolved = this.#resolve(req.voice);
    if (!resolved) throw new SpeechSynthesisPermanentError(`Unknown voice: ${req.voice}`);
    const { service, voice } = resolved;
    const configured = maxSpeechCharacters(service);
    const limit =
      configured && options?.download && miniMaxSpeechEndpoint(service)
        ? Math.min(configured, 3000)
        : configured;
    if (!limit || Array.from(req.text).length <= limit) {
      return this.#synthesizeRequest(service, voice, req.text, signal, options?.download);
    }
    const chunks: ArrayBuffer[] = [];
    let durationMs: number | undefined = 0;
    for (const part of splitSpeechText(req.text, limit)) {
      if (!part.trim()) continue;
      const result = await this.#synthesizeRequest(service, voice, part, signal, options?.download);
      chunks.push(result.audio);
      durationMs =
        durationMs === undefined || result.durationMs === undefined
          ? undefined
          : durationMs + result.durationMs;
    }
    if (!chunks.length) throw new SpeechSynthesisPermanentError('No text to synthesize');
    return { audio: await joinSpeechAudio(chunks, signal), boundaries: [], durationMs };
  }

  get canBatchDownloads(): boolean {
    return this.getServices().some(
      (service) =>
        readSynthesisLimit(service.maxSynthesisCharacters) !== undefined &&
        !!miniMaxSpeechEndpoint(service),
    );
  }

  *#downloadBatches(sentences: SpeechDownloadSentence[]) {
    for (let start = 0; start < sentences.length; ) {
      const first = sentences[start++]!;
      const config = this.#resolve(first.req.voice);
      if (!config || !miniMaxSpeechEndpoint(config.service)) continue;
      const configured = maxSpeechCharacters(config.service);
      if (!configured) continue;
      const limit = Math.min(configured, 3000);

      const batch = [first];
      let size = Array.from(first.req.text).length;
      while (start < sentences.length) {
        const next = sentences[start]!;
        const more = 1 + Array.from(next.req.text).length;
        if (
          size + more > limit ||
          next.ordinal !== batch.at(-1)!.ordinal + 1 ||
          next.req.voice !== first.req.voice ||
          next.req.lang !== first.req.lang ||
          next.req.pitch !== first.req.pitch
        )
          break;
        batch.push(next);
        size += more;
        start++;
      }
      if (batch.length > 1) yield { ...config, batch };
    }
  }

  async *synthesizeDownloadBatches(
    sentences: SpeechDownloadSentence[],
    signal: AbortSignal,
    download: DownloadSynthesisOptions = { order: 0 },
  ): AsyncIterable<SpeechDownloadClip> {
    const batches = this.#downloadBatches(sentences);
    // Retain only a few returned WAVs per section while waiting for cache
    // writes. The shared scheduler sets the actual per-service HTTP limit.
    const controller = new AbortController();
    const stop = () => controller.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    type Outcome = { id: number; clips?: SpeechDownloadClip[] } | { id: number; error: unknown };
    const pending = new Map<number, Promise<Outcome>>();
    const sizes = new Map<number, number>();
    let bufferedCharacters = 0;
    let id = 0;
    let subtitleFailures = 0;
    let next = batches.next();
    try {
      while (!signal.aborted && (!next.done || pending.size)) {
        while (
          !signal.aborted &&
          !next.done &&
          pending.size < offlineConcurrency(next.value.service)
        ) {
          const { service, voice, batch } = next.value;
          const characters = batch.reduce(
            (total, sentence) => total + Array.from(sentence.req.text).length,
            0,
          );
          if (bufferedCharacters + characters > 12_000) break;
          const batchId = id++;
          bufferedCharacters += characters;
          sizes.set(batchId, characters);
          pending.set(
            batchId,
            this.#synthesizeBatch(service, voice, batch, controller.signal, download).then(
              (clips) => ({ id: batchId, clips }),
              (error: unknown) => ({ id: batchId, error }),
            ),
          );
          next = batches.next();
        }
        if (!pending.size) break;
        const outcome = await Promise.race(pending.values());
        pending.delete(outcome.id);
        bufferedCharacters -= sizes.get(outcome.id)!;
        sizes.delete(outcome.id);
        if (signal.aborted) return;
        if ('error' in outcome) throw outcome.error;
        if (!outcome.clips) continue;
        if (outcome.clips.length === 0) {
          if (++subtitleFailures >= 2) {
            throw new SpeechSynthesisFatalError(MINIMAX_SUBTITLE_ALIGNMENT_FAILED);
          }
        } else {
          subtitleFailures = 0;
        }
        for (const clip of outcome.clips) {
          if (signal.aborted) return;
          yield clip;
        }
      }
    } finally {
      controller.abort();
      signal.removeEventListener('abort', stop);
      await Promise.all(pending.values());
    }
  }

  async #synthesizeBatch(
    service: CustomTTSService,
    voice: string,
    batch: SpeechDownloadSentence[],
    signal: AbortSignal,
    download: DownloadSynthesisOptions,
  ): Promise<SpeechDownloadClip[] | undefined> {
    const texts = batch.map(({ req }) => req.text);
    const synthesize = () =>
      this.#synthesizeRequest(service, voice, texts.join('\n'), signal, download, true);
    let speech;
    try {
      speech = await synthesize();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SpeechSynthesisFatalError) throw error;
      if (error instanceof SpeechSynthesisPermanentError) return undefined;
      try {
        speech = await synthesize();
      } catch (retryError) {
        signal.throwIfAborted();
        if (retryError instanceof SpeechSynthesisFatalError) throw retryError;
        return undefined;
      }
    }
    if (!speech.subtitleUrl) return [];
    const subtitleUrl = speech.subtitleUrl;
    const load = () => getMiniMaxSpeechCuts(subtitleUrl, texts, signal);
    const timing = await load().catch(() => {
      signal.throwIfAborted();
      return load().catch(() => null);
    });
    if (!timing || signal.aborted) return [];
    const clips = splitPcmWav(speech.audio, timing.cuts, timing.end);
    return (
      clips?.map((clip, index) => ({
        ordinal: batch[index]!.ordinal,
        result: { ...clip, boundaries: [] },
      })) ?? []
    );
  }

  #synthesizeRequest(
    service: CustomTTSService,
    voice: string,
    text: string,
    signal: AbortSignal,
    download?: DownloadSynthesisOptions,
    withSubtitles = false,
  ): Promise<SpeechSynthesisResult & { subtitleUrl?: string }> {
    return runSpeechRequest(service, signal, download, () =>
      this.#sendSpeechRequest(service, voice, text, signal, withSubtitles),
    );
  }

  async #sendSpeechRequest(
    service: CustomTTSService,
    voice: string,
    text: string,
    signal: AbortSignal,
    withSubtitles = false,
  ): Promise<SpeechSynthesisResult & { subtitleUrl?: string }> {
    if (signal.aborted) throw abortError();
    if (usesOpenAIRealtime(service)) {
      return {
        audio: await synthesizeOpenAIRealtime(service, text, voice, signal),
        boundaries: [],
      };
    }
    const isMiMo = isMiMoService(service);
    const miniMaxEndpoint = miniMaxSpeechEndpoint(service);
    // Follow the caller's signal only while the request is in flight: tauriFetch
    // rejects unhandled when a finished request is aborted.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const body = isMiMo
        ? {
            model: service.model,
            messages: [
              ...(service.instructions ? [{ role: 'user', content: service.instructions }] : []),
              { role: 'assistant', content: text },
            ],
            audio: { format: 'mp3', voice },
          }
        : {
            model: service.model,
            input: text,
            voice,
            ...(service.responseFormat !== 'none' && {
              response_format: service.responseFormat ?? 'mp3',
            }),
            ...(service.instructions ? { instructions: service.instructions } : {}),
          };
      const res = await getAIFetch()(miniMaxEndpoint?.href ?? speechEndpoint(service), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(service) },
        body: JSON.stringify(
          miniMaxEndpoint
            ? {
                ...miniMaxSpeechBody(service, text, voice),
                ...(withSubtitles && {
                  audio_setting: { format: 'wav' },
                  subtitle_enable: true,
                  subtitle_type: 'word',
                }),
              }
            : body,
        ),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 429) pauseSpeechRequests(service, res.headers.get('Retry-After'));
        const detail = await res.text().catch(() => '');
        const safeDetail =
          miniMaxEndpoint && service.apiKey
            ? detail.replaceAll(service.apiKey, '[redacted]')
            : detail;
        const message = `${service.name}: HTTP ${res.status}${safeDetail ? ` ${safeDetail.slice(0, 300)}` : ''}`;
        if (FATAL_STATUSES.has(res.status) || (miniMaxEndpoint && res.status === 402)) {
          throw new SpeechSynthesisFatalError(message);
        }
        if (res.status < 500 && !TRANSIENT_STATUSES.has(res.status)) {
          throw new SpeechSynthesisPermanentError(message);
        }
        throw new Error(message);
      }
      if (miniMaxEndpoint) {
        return { ...(await decodeMiniMaxSpeech(res, service)), boundaries: [] };
      }
      const audio = isMiMo ? await decodeMiMoAudio(res) : unwrapNestedWav(await res.arrayBuffer());
      return { audio, boundaries: [] };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  #resolve(voiceId: string): { service: CustomTTSService; voice: string } | null {
    const sep = voiceId.indexOf(':');
    if (sep < 0) return null;
    const service = this.getServices().find((s) => s.id === voiceId.slice(0, sep));
    return service ? { service, voice: voiceId.slice(sep + 1) } : null;
  }
}
