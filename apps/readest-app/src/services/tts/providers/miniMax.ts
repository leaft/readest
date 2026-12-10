import { getAIFetch } from '@/services/ai/utils/httpFetch';
import type { CustomTTSService } from '@/types/customTTS';
import { pauseSpeechRequests } from './speechRateLimit';
import { SpeechSynthesisFatalError, SpeechSynthesisPermanentError } from './types';

export const MINIMAX_TTS_BASE_URLS = ['https://api.minimax.cn/v1', 'https://api.minimax.io/v1'];
export const MINIMAX_TTS_MODELS = ['speech-2.8-turbo', 'speech-2.8-hd'] as const;
export const MINIMAX_TTS_VOICES = ['male-qn-qingse', 'female-shaonv'] as const;

const miniMaxHosts = new Set([
  'api.minimax.cn',
  'api.minimax.io',
  'api.minimaxi.com',
  'api-bj.minimaxi.com',
]);

// Only official API hosts use the native protocol. Gateways can expose the
// same model names with an OpenAI-compatible request and response.
export const miniMaxSpeechEndpoint = (service: Pick<CustomTTSService, 'baseUrl'>): URL | null => {
  try {
    const url = new URL(service.baseUrl);
    if (!miniMaxHosts.has(url.hostname) || !['http:', 'https:'].includes(url.protocol)) return null;
    url.protocol = 'https:';
    url.pathname = '/v1/t2a_v2';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
};

export const miniMaxSpeechBody = (service: CustomTTSService, text: string, voice: string) => ({
  model: service.model,
  text,
  stream: false,
  voice_setting: { voice_id: voice },
  audio_setting: { format: service.responseFormat === 'wav' ? 'wav' : 'mp3' },
  language_boost: 'auto',
  output_format: 'hex',
});

interface MiniMaxSpeechResponse {
  data?: { audio?: unknown; status?: number; subtitle_file?: unknown };
  extra_info?: { audio_length?: number };
  base_resp?: { status_code?: number; status_msg?: string };
}

// MiniMax may return a service error in an HTTP 200 response.
// https://platform.minimax.cn/docs/api-reference/errorcode
const fatalCodes = new Set([1004, 1008, 20132, 2022, 2042, 2043, 2049, 2053, 2054, 2056]);
const permanentCodes = new Set([1026, 1027, 1042, 2013, 2014]);

export const decodeMiniMaxSpeech = async (
  response: Response,
  service: CustomTTSService,
): Promise<{ audio: ArrayBuffer; subtitleUrl?: string; durationMs?: number }> => {
  const body = (await response.json()) as MiniMaxSpeechResponse | null;
  const code = body?.base_resp?.status_code;
  if (code !== undefined && code !== 0) {
    const details = body?.base_resp?.status_msg || 'Request failed';
    const message = `MiniMax ${code}: ${(service.apiKey ? details.replaceAll(service.apiKey, '[redacted]') : details).slice(0, 300)}`;
    if (code === 1002 || code === 1039)
      pauseSpeechRequests(service, response.headers.get('Retry-After'));
    if (fatalCodes.has(code)) throw new SpeechSynthesisFatalError(message);
    if (permanentCodes.has(code)) throw new SpeechSynthesisPermanentError(message);
    throw new Error(message);
  }

  const hex = body?.data?.audio;
  if (
    typeof hex !== 'string' ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(hex) ||
    (body?.data?.status !== undefined && body.data.status !== 2)
  ) {
    throw new Error('MiniMax returned no complete audio');
  }

  const audio = new Uint8Array(hex.length / 2);
  for (let i = 0; i < audio.length; i++) {
    audio[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const subtitleUrl = body?.data?.subtitle_file;
  const durationMs = body?.extra_info?.audio_length;
  return {
    audio: audio.buffer,
    ...(typeof subtitleUrl === 'string' && { subtitleUrl }),
    ...(typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs > 0 && { durationMs }),
  };
};

interface Subtitle {
  text?: unknown;
  word?: unknown;
  time_begin?: unknown;
  time_end?: unknown;
  timestamped_words?: unknown;
}

const spokenText = (text: unknown): string =>
  typeof text === 'string'
    ? text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s\p{P}]/gu, '')
    : '';

const matchSentences = (rows: Subtitle[], sentences: string[]) => {
  const tokens = rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const words = (Array.isArray(row.timestamped_words) ? row.timestamped_words : []) as Subtitle[];
    const sameText =
      words.length && words.map((word) => spokenText(word?.word)).join('') === spokenText(row.text);
    return (sameText ? words : [row]).flatMap((token) => {
      const text = spokenText(token.word ?? token.text);
      return text ? [{ text, start: token.time_begin, end: token.time_end }] : [];
    });
  });
  const cuts: number[] = [];
  let tokenIndex = 0;
  let lastEnd = 0;
  for (const [index, sentence] of sentences.entries()) {
    const expected = spokenText(sentence);
    if (!expected) return null;
    let matched = '';
    while (matched.length < expected.length) {
      const token = tokens[tokenIndex++];
      if (
        !token ||
        typeof token.start !== 'number' ||
        typeof token.end !== 'number' ||
        !Number.isFinite(token.start) ||
        !Number.isFinite(token.end) ||
        token.start < lastEnd ||
        token.end <= token.start
      )
        return null;
      if (!matched && index > 0) cuts.push((lastEnd + token.start) / 2);
      lastEnd = token.end;
      matched += token.text;
      if (!expected.startsWith(matched)) return null;
    }
  }
  return tokenIndex === tokens.length ? { cuts, end: lastEnd } : null;
};

export const getMiniMaxSpeechCuts = async (
  subtitleUrl: string,
  sentences: string[],
  signal: AbortSignal,
): Promise<{ cuts: number[]; end: number } | null> => {
  const url = new URL(subtitleUrl);
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 10_000);
  try {
    // The signed URL may be on a separate CDN. Never forward the API key.
    const response = await getAIFetch()(url.href, { signal: controller.signal });
    if (!response.ok) throw new Error(`MiniMax subtitles: HTTP ${response.status}`);
    const rows: unknown = await response.json();
    return Array.isArray(rows) ? matchSentences(rows, sentences) : null;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
};
