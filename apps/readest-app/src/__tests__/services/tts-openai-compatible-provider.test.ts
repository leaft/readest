// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import {
  customVoiceId,
  OpenAICompatibleSpeechProvider,
  OPENAI_TTS_VOICES,
} from '@/services/tts/providers/openaiCompatible';
import {
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
} from '@/services/tts/providers/types';
import type { CustomTTSService } from '@/types/customTTS';
import { CachingProvider, computeTTSCacheKey } from '@/services/tts/providers/cache';

const service = (overrides: Partial<CustomTTSService> = {}): CustomTTSService => ({
  id: 's1',
  name: 'My TTS',
  baseUrl: 'https://tts.example.com/v1/',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini-tts',
  addedAt: 1,
  updatedAt: 1,
  ...overrides,
});

const audioResponse = (bytes = [1, 2, 3]) =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });

const req = (voice: string, text = 'Hello there.') => ({ lang: 'en', text, voice, pitch: 1 });

// A RIFF/WAVE file of the given chunks, padded to even lengths as RIFF requires.
const wav = (chunks: [string, number[]][]): Uint8Array<ArrayBuffer> => {
  const body = chunks.flatMap(([id, payload]) => {
    const size = payload.length;
    const sizeBytes = [size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, size >>> 24];
    return [...id].map((c) => c.charCodeAt(0)).concat(sizeBytes, payload, size & 1 ? [0] : []);
  });
  const size = body.length + 4;
  return new Uint8Array([
    ...[...'RIFF'].map((c) => c.charCodeAt(0)),
    ...[size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, size >>> 24],
    ...[...'WAVE'].map((c) => c.charCodeAt(0)),
    ...body,
  ]);
};
// PCM, mono, 24 kHz, 16-bit: what Gemini TTS returns.
const PCM_FMT = [1, 0, 1, 0, 0xc0, 0x5d, 0, 0, 0x80, 0xbb, 0, 0, 2, 0, 16, 0];

const wavResponse = (bytes: Uint8Array<ArrayBuffer>) =>
  new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/wav' } });

describe('OpenAICompatibleSpeechProvider', () => {
  let services: CustomTTSService[];
  let allowed: boolean;
  let provider: OpenAICompatibleSpeechProvider;

  beforeEach(() => {
    fetchMock.mockReset();
    services = [service()];
    allowed = true;
    provider = new OpenAICompatibleSpeechProvider(
      () => services,
      async () => allowed,
    );
  });

  it('paces synthesis requests for the same configured model and cancels waiting requests', async () => {
    vi.useFakeTimers();
    try {
      services = [service({ id: 'rpm-test', requestsPerMinute: 120 })];
      fetchMock.mockImplementation(async () => audioResponse());

      const signal = new AbortController().signal;
      const otherReader = new OpenAICompatibleSpeechProvider(
        () => services,
        async () => true,
      );
      const first = provider.synthesize(req('rpm-test:alloy', 'First.'), signal);
      const canceled = new AbortController();
      const second = expect(
        otherReader.synthesize(req('rpm-test:alloy', 'Canceled.'), canceled.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      const third = otherReader.synthesize(req('rpm-test:alloy', 'Third.'), signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      canceled.abort();
      await second;
      await vi.advanceTimersByTimeAsync(499);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, third]);
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).input)).toEqual([
        'First.',
        'Third.',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps 20 RPM and serves playback ahead of offline work with a cap of 50', async () => {
    vi.useFakeTimers();
    try {
      services = [
        service({ id: 'priority-test', requestsPerMinute: 20, offlineDownloadConcurrency: 50 }),
      ];
      fetchMock.mockImplementation(async () => audioResponse());
      const signal = new AbortController().signal;
      const voice = 'priority-test:alloy';
      const start = (text: string, order: number) =>
        provider.synthesize(req(voice, text), signal, { download: { order } });
      const jobs = [
        start('Chapter one, first batch.', 1),
        start('Chapter two, first batch.', 2),
        start('Chapter one, second batch.', 1),
        provider.synthesize(req(voice, 'Play now.'), signal),
      ];
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(6000);
      await Promise.all(jobs);
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).input)).toEqual([
        'Chapter one, first batch.',
        'Play now.',
        'Chapter one, second batch.',
        'Chapter two, first batch.',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([1, 50])('admits at most %i offline requests with no RPM configured', async (cap) => {
    services = [service({ id: `cap-${cap}`, offlineDownloadConcurrency: cap })];
    const gate = Promise.withResolvers<void>();
    fetchMock.mockImplementation(async () => {
      await gate.promise;
      return audioResponse();
    });
    const signal = new AbortController().signal;
    const jobs = Array.from({ length: cap + 1 }, (_, i) =>
      provider.synthesize(req(`cap-${cap}:alloy`, `Sentence ${i}`), signal, {
        download: { order: 0 },
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(cap);
    gate.resolve();
    await Promise.all(jobs);
    expect(fetchMock).toHaveBeenCalledTimes(cap + 1);
  });

  it('promotes an offline sentence when playback needs the same cache entry', async () => {
    vi.useFakeTimers();
    try {
      services = [service({ id: 'promoted', requestsPerMinute: 20 })];
      fetchMock.mockImplementation(async () => audioResponse());
      const signal = new AbortController().signal;
      const cache = new CachingProvider(provider, { get: async () => null, put: async () => {} });
      const speak = (text: string, order: number) =>
        cache.synthesize(req('promoted:alloy', text), signal, { download: { order } });
      const first = speak('First.', 0);
      await vi.advanceTimersByTimeAsync(0);
      const nextChapter = speak('Next chapter.', 0);
      const queued = speak('Play this sentence.', 1);
      const listen = cache.synthesize(req('promoted:alloy', 'Play this sentence.'), signal);
      await vi.advanceTimersByTimeAsync(6000);
      await Promise.all([first, queued, listen, nextChapter]);
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).input)).toEqual([
        'First.',
        'Play this sentence.',
        'Next chapter.',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors Retry-After across requests for the same service', async () => {
    vi.useFakeTimers();
    try {
      services = [service({ id: 'paused', requestsPerMinute: 20 })];
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '10' } }))
        .mockImplementation(async () => audioResponse());
      const signal = new AbortController().signal;
      const first = expect(
        provider.synthesize(req('paused:alloy', 'Rate limited.'), signal),
      ).rejects.toThrow('429');
      const onRateLimit = vi.fn();
      const next = provider.synthesize(req('paused:alloy', 'Later.'), signal, {
        download: { order: 0, onRateLimit },
      });
      await first;
      await vi.advanceTimersByTimeAsync(9999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onRateLimit).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits an overlong sentence at Unicode character boundaries and rejoins its audio', async () => {
    services = [service({ maxSynthesisCharacters: 4, responseFormat: 'wav' })];
    fetchMock
      .mockResolvedValueOnce(
        wavResponse(
          wav([
            ['fmt ', PCM_FMT],
            ['data', [1, 2]],
          ]),
        ),
      )
      .mockResolvedValueOnce(
        wavResponse(
          wav([
            ['fmt ', PCM_FMT],
            ['data', [3, 4, 5, 6]],
          ]),
        ),
      );

    const result = await provider.synthesize(
      req('s1:alloy', '甲乙😀丁戊己'),
      new AbortController().signal,
    );
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).input)).toEqual([
      '甲乙😀丁',
      '戊己',
    ]);
    expect(new Uint8Array(result.audio)).toEqual(
      wav([
        ['fmt ', PCM_FMT],
        ['data', [1, 2, 3, 4, 5, 6]],
      ]),
    );
  });

  it('plays a legacy MiniMax route from disk after changing to the preset URL', async () => {
    services = [service({ baseUrl: 'https://api.minimax.cn/v1', model: 'speech-2.8-turbo' })];
    const request = req('s1:male-qn-qingse');
    const scope = JSON.stringify(['https://api.minimax.cn/v1/t2a_v2', 'speech-2.8-turbo', null]);
    const key = computeTTSCacheKey(`${provider.id}#${scope}`, request);
    const audio = new Uint8Array([1, 2, 3]).buffer;
    const store = {
      get: vi.fn(async (id: string) => (id === key ? { audio, boundaries: [] } : null)),
      put: vi.fn(),
      cachedKeys: vi.fn(async (keys: string[]) => new Set(keys.includes(key) ? [key] : [])),
    };
    const cached = new CachingProvider(provider, store);
    expect(await cached.cachedSentences(0, [{ ordinal: 0, req: request }], false)).toEqual(
      new Set([0]),
    );
    expect(
      await cached.cachedSentences(0, [{ ordinal: 0, req: req('s1:female-shaonv') }], false),
    ).toEqual(new Set());
    expect((await cached.synthesize(request, new AbortController().signal)).audio).toEqual(audio);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists the voices each service reports, namespaced by service id', async () => {
    services = [
      service(),
      service({ id: 's2', baseUrl: 'http://kokoro.lan:8880/v1', apiKey: undefined }),
      service({ id: 's3', baseUrl: 'https://api.openai.com/v1' }),
    ];
    fetchMock.mockImplementation(async (url: string) => {
      // Kokoro-FastAPI style objects, plain names, and no listing at all.
      if (url.startsWith('https://tts.example.com/')) {
        return Response.json({ voices: [{ id: 'af_heart', name: 'af_heart' }, { id: 'am_adam' }] });
      }
      if (url.startsWith('http://kokoro.lan:8880/')) return Response.json({ voices: ['nova'] });
      return new Response('Not found', { status: 404 });
    });
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => v.id)).toEqual([
      's1:af_heart',
      's1:am_adam',
      's2:nova',
      ...OPENAI_TTS_VOICES.map((v) => `s3:${v}`),
    ]);
    expect(voices[0]!.name).toBe('af_heart');
    const [url, init] = fetchMock.mock.calls.find(([u]) => u.includes('tts.example.com'))!;
    expect(url).toBe('https://tts.example.com/v1/audio/voices');
    expect(init.headers.Authorization).toBe('Bearer sk-test');
  });

  it("tells a Kokoro voice's language from its name; others read any language", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ voices: ['af_heart', 'bm_george', 'zf_xiaobei', 'jm_kumo', 'nova'] }),
    );
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => [v.name, v.lang])).toEqual([
      ['af_heart', 'en-US'],
      ['bm_george', 'en-GB'],
      ['zf_xiaobei', 'zh-CN'],
      ['jm_kumo', 'ja-JP'],
      ['nova', 'mul'],
    ]);
  });

  it("tells a Kokoro voice's gender from its name; others state none", async () => {
    fetchMock.mockResolvedValue(Response.json({ voices: ['af_heart', 'jm_kumo', 'nova'] }));
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => [v.name, v.gender])).toEqual([
      ['af_heart', 'female'],
      ['jm_kumo', 'male'],
      ['nova', undefined],
    ]);
  });

  it("shows a listed voice's name but speaks with its id", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        voices: [
          { id: 'voice-7f3a', name: 'Narrator', lang: 'en-US' },
          { id: 'F1', lang: 'en-US' },
        ],
      }),
    );
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => [v.id, v.name])).toEqual([
      ['s1:voice-7f3a', 'Narrator'],
      ['s1:F1', 'F1'],
    ]);
    // The service names its voices: the picker shows them untranslated.
    expect(voices.every((v) => v.literalName)).toBe(true);
    fetchMock.mockResolvedValueOnce(audioResponse());
    await provider.synthesize(req(voices[0]!.id), new AbortController().signal);
    const [, init] = fetchMock.mock.calls.at(-1)!;
    expect(JSON.parse(init.body).voice).toBe('voice-7f3a');
  });

  it('falls back to the standard OpenAI voices when the listing fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => v.name)).toEqual(OPENAI_TTS_VOICES);
  });

  it('uses the voice names typed for a service instead of asking it', async () => {
    services = [service({ voices: ' Kore, Puck ,, Zephyr ' })];
    const voices = await provider.getAllVoices();
    expect(voices.map((v) => [v.id, v.name])).toEqual([
      ['s1:Kore', 'Kore'],
      ['s1:Puck', 'Puck'],
      ['s1:Zephyr', 'Zephyr'],
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('queries no service without premium', async () => {
    allowed = false;
    expect(await provider.getAllVoices()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unavailable without premium or without services', async () => {
    expect(await provider.init()).toBe(true);
    allowed = false;
    expect(await provider.init()).toBe(false);
    allowed = true;
    services = [];
    expect(await provider.init()).toBe(false);
  });

  it('posts an OpenAI speech request to the service the voice belongs to', async () => {
    services = [service({ instructions: 'Calm narrator.' })];
    fetchMock.mockResolvedValue(audioResponse([7, 8]));
    const result = await provider.synthesize(
      req(customVoiceId('s1', 'kokoro:af_bella')),
      new AbortController().signal,
    );
    expect(new Uint8Array(result.audio)).toEqual(new Uint8Array([7, 8]));
    expect(result.boundaries).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://tts.example.com/v1/audio/speech');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer sk-test' });
    expect(JSON.parse(init.body)).toEqual({
      model: 'gpt-4o-mini-tts',
      input: 'Hello there.',
      voice: 'kokoro:af_bella',
      response_format: 'mp3',
      instructions: 'Calm narrator.',
    });
  });

  it('requests the configured audio format, or none for the service default', async () => {
    fetchMock.mockImplementation(async () => audioResponse());
    const sentBody = async (responseFormat?: CustomTTSService['responseFormat']) => {
      services = [service({ responseFormat })];
      fetchMock.mockClear();
      await provider.synthesize(req('s1:nova'), new AbortController().signal);
      return JSON.parse(fetchMock.mock.calls[0]![1].body);
    };
    expect((await sentBody(undefined)).response_format).toBe('mp3');
    expect((await sentBody('wav')).response_format).toBe('wav');
    expect(await sentBody('none')).not.toHaveProperty('response_format');
  });

  it('hands back, unchanged, the WAV a proxy wrapped in another WAV', async () => {
    // LiteLLM wraps Gemini's whole WAV, C2PA manifest included, as PCM samples.
    const gemini = wav([
      ['fmt ', PCM_FMT],
      ['data', [1, 2, 3, 4, 5, 6]],
      ['C2PA', [9, 9, 9]],
    ]);
    fetchMock.mockResolvedValue(
      wavResponse(
        wav([
          ['fmt ', PCM_FMT],
          ['data', [...gemini]],
        ]),
      ),
    );
    const result = await provider.synthesize(req('s1:Kore'), new AbortController().signal);
    expect(new Uint8Array(result.audio)).toEqual(gemini);
  });
  it('passes other audio through untouched', async () => {
    const plain = wav([
      ['fmt ', PCM_FMT],
      ['data', [1, 2, 3, 4]],
      ['C2PA', [9, 9, 9]],
    ]);
    for (const bytes of [plain, new Uint8Array([0xff, 0xf3, 1, 2])]) {
      fetchMock.mockResolvedValueOnce(wavResponse(bytes));
      const result = await provider.synthesize(req('s1:Kore'), new AbortController().signal);
      expect(new Uint8Array(result.audio)).toEqual(bytes);
    }
  });

  it('accepts a base URL pasted with the endpoint on it', async () => {
    for (const baseUrl of [
      'https://tts.example.com/v1/audio/speech',
      'https://tts.example.com/v1/audio/voices/',
    ]) {
      services = [service({ baseUrl })];
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => audioResponse());
      await provider.getAllVoices();
      await provider.synthesize(req('s1:nova'), new AbortController().signal);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://tts.example.com/v1/audio/voices',
        'https://tts.example.com/v1/audio/speech',
      ]);
    }
  });

  it('sends no Authorization header without a key', async () => {
    services = [service({ apiKey: undefined })];
    fetchMock.mockResolvedValue(audioResponse());
    await provider.synthesize(req('s1:nova'), new AbortController().signal);
    expect(fetchMock.mock.calls[0]![1].headers).not.toHaveProperty('Authorization');
  });

  it('skips a voice whose service no longer exists', async () => {
    await expect(
      provider.synthesize(req('gone:nova'), new AbortController().signal),
    ).rejects.toBeInstanceOf(SpeechSynthesisPermanentError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ends the session on auth and endpoint errors', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":"bad key"}', { status: 401 }));
    const err = await provider
      .synthesize(req('s1:nova'), new AbortController().signal)
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpeechSynthesisFatalError);
    expect(err.message).toContain('401');
    expect(err.message).toContain('bad key');
  });

  it('skips a sentence the service rejects, retries rate limits and server errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response('bad input', { status: 400 }));
    await expect(
      provider.synthesize(req('s1:nova'), new AbortController().signal),
    ).rejects.toBeInstanceOf(SpeechSynthesisPermanentError);
    for (const status of [429, 500]) {
      fetchMock.mockResolvedValueOnce(new Response('busy', { status }));
      const err = await provider
        .synthesize(req('s1:nova'), new AbortController().signal)
        .catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(SpeechSynthesisPermanentError);
      expect(err).not.toBeInstanceOf(SpeechSynthesisFatalError);
    }
  });

  it('aborts the request with the caller signal and detaches once done', async () => {
    const outer = new AbortController();
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init) => {
      requestSignal = init.signal;
      return Promise.resolve(audioResponse());
    });
    await provider.synthesize(req('s1:nova'), outer.signal);
    outer.abort();
    // A stop after the reply must not abort the finished request (tauriFetch
    // would raise an unhandled "resource id is invalid").
    expect(requestSignal!.aborted).toBe(false);

    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    const live = new AbortController();
    const pending = provider.synthesize(req('s1:nova'), live.signal);
    live.abort();
    await expect(pending).rejects.toThrow('Aborted');
  });

  it('scopes the audio cache to the settings that change the audio', () => {
    const scope = () => provider.cacheScope(req('s1:nova'));
    const before = scope();
    services = [service({ model: 'tts-1' })];
    expect(scope()).not.toBe(before);
    const model = scope();
    services = [service({ model: 'tts-1', instructions: 'Whisper.' })];
    expect(scope()).not.toBe(model);
    const instructions = scope();
    services = [service({ model: 'tts-1', instructions: 'Whisper.', apiKey: 'other' })];
    expect(scope()).toBe(instructions);
    services = [service({ model: 'tts-1', instructions: 'Whisper.', responseFormat: 'mp3' })];
    expect(scope()).toBe(instructions);
    services = [service({ model: 'tts-1', instructions: 'Whisper.', responseFormat: 'none' })];
    expect(scope()).not.toBe(instructions);
  });
});
