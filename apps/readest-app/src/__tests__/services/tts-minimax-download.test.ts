// @vitest-environment happy-dom
import { expect, test, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import '@/services/environment';
import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import { TTSDownloader } from '@/services/tts/TTSDownloader';
import { CachingProvider, type TTSCacheEntry } from '@/services/tts/providers/cache';
import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';

const texts = ['甲甲。', '乙乙。', '丙丙。'];
const sentences = texts.map((text, ordinal) => ({
  text,
  ordinal,
  lang: 'zh-CN',
  label: `0:${ordinal}`,
}));
const service = {
  id: 'native',
  name: 'MiniMax',
  baseUrl: 'https://api.minimax.cn/v1',
  model: 'speech-2.8-turbo',
  apiKey: 'fixture-key',
  voices: 'narrator',
  maxSynthesisCharacters: 7,
  addedAt: 1,
  updatedAt: 1,
};

// 6 one-millisecond mono PCM frames. The two clips have different samples.
const batchWav =
  '524946463000000057415645666d74201000000001000100e8030000d007000002001000646174610c000000110022003300440055006600';

const setup = async (
  source = sentences,
  maxSynthesisCharacters = service.maxSynthesisCharacters,
) => {
  const entries = new Map<string, TTSCacheEntry>();
  const store = {
    get: async (key: string) => entries.get(key) ?? null,
    put: async (key: string, entry: TTSCacheEntry) => {
      entries.set(key, entry);
    },
    cachedKeys: async (keys: string[]) => new Set(keys.filter((key) => entries.has(key))),
    recordMarkKeys: vi.fn(async () => {}),
    recordMarkKey: vi.fn(async (_section: number, _ordinal: number, _key: string) => {}),
  };
  const provider = new CachingProvider(
    new OpenAICompatibleSpeechProvider(
      () => [{ ...service, maxSynthesisCharacters }],
      async () => true,
    ),
    store,
  );
  const client = new BufferedTTSClient(provider);
  await client.init();
  const downloader = new TTSDownloader({ enumerateSection: async () => source }, client);
  return { downloader, provider, store };
};

test('starts a second batch in the same chapter before the first one returns', async () => {
  const more = ['甲甲。', '乙乙。', '丙丙。', '丁丁。'].map((text, ordinal) => ({
    text,
    ordinal,
    lang: 'zh-CN',
    label: `0:${ordinal}`,
  }));
  const { downloader } = await setup(more);
  const first = Promise.withResolvers<Response>();
  fetchMock.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.text === '甲甲。\n乙乙。') return first.promise;
    return Response.json({ data: { audio: 'aabb' } });
  });
  const signal = new AbortController();
  const download = downloader.download([0], undefined, signal.signal);
  try {
    await vi.waitFor(
      () => {
        const texts = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).text);
        expect(texts).toContain('丙丙。\n丁丁。');
      },
      { timeout: 200 },
    );
  } finally {
    signal.abort();
    first.resolve(Response.json({ data: { audio: 'aabb' } }));
    await download;
  }
});

test('downloads nearby sentences in a single billed request and reuses each original cache key', async () => {
  const { downloader, provider, store } = await setup();
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === 'https://cdn.example.test/timings.json') {
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
      // The service may put both sentences in one subtitle row.
      return Response.json([
        {
          text: '甲甲。乙乙。',
          time_begin: 0,
          time_end: 6,
          timestamped_words: [
            { word: '甲甲', time_begin: 0, time_end: 2 },
            { word: '乙乙', time_begin: 4, time_end: 6 },
          ],
        },
      ]);
    }
    const body = JSON.parse(String(init?.body));
    return Response.json({
      data: {
        audio: body.subtitle_enable ? batchWav : 'aabb',
        ...(body.subtitle_enable && { subtitle_file: 'https://cdn.example.test/timings.json' }),
      },
    });
  });

  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 3 });
  const requests = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(requests.map(([, init]) => JSON.parse(init.body).text)).toEqual([
    '甲甲。\n乙乙。',
    '丙丙。',
  ]);
  for (const [index, expected] of [
    [0, [17, 0, 34, 0, 51, 0]],
    [1, [68, 0, 85, 0, 102, 0]],
  ] as const) {
    const { audio } = await provider.synthesize(
      { text: texts[index]!, lang: 'zh-CN', voice: 'native:narrator', pitch: 1 },
      new AbortController().signal,
    );
    expect([...new Uint8Array(audio).slice(44)]).toEqual(expected);
  }
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(store.recordMarkKey.mock.calls.map(([section, ordinal]) => [section, ordinal])).toEqual([
    [0, 0],
    [0, 1],
    [0, 2],
  ]);
});

test('aligns a spoken number with repeated source offsets and a silent emoji', async () => {
  const passages = ['12号。', '🌙 夜。'];
  const source = passages.map((text, ordinal) => ({
    text,
    ordinal,
    lang: 'zh-CN',
    label: `0:${ordinal}`,
  }));
  const { downloader, provider } = await setup(source, 20);
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('timings.json')) {
      return Response.json([
        {
          text: '12号。🌙 夜。',
          time_begin: 0,
          time_end: 6,
          timestamped_words: [
            {
              word: '12',
              word_begin: 0,
              word_end: 2,
              pronounce_word: '十',
              time_begin: 0,
              time_end: 0.5,
            },
            {
              word: '12',
              word_begin: 0,
              word_end: 2,
              pronounce_word: '二',
              time_begin: 0.5,
              time_end: 1,
            },
            { word: '号', word_begin: 2, word_end: 3, time_begin: 1, time_end: 2 },
            { word: '夜', word_begin: 8, word_end: 9, time_begin: 4, time_end: 6 },
          ],
        },
      ]);
    }
    return Response.json({
      data: JSON.parse(String(init?.body)).subtitle_enable
        ? { audio: batchWav, subtitle_file: 'https://cdn.example.test/timings.json' }
        : { audio: 'aabb' },
    });
  });

  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 2 });
  const result = await provider.synthesize(
    { text: passages[1]!, lang: 'zh-CN', voice: 'native:narrator', pitch: 1 },
    new AbortController().signal,
  );
  expect([...new Uint8Array(result.audio).slice(44)]).toEqual([68, 0, 85, 0, 102, 0]);
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

test('falls back to individual synthesis when the returned timestamps do not match the book', async () => {
  const { downloader, provider } = await setup();
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('timings.json')) {
      return Response.json([
        { text: 'This is not the requested text.', time_begin: 0, time_end: 5 },
      ]);
    }
    const body = JSON.parse(String(init?.body));
    return Response.json({
      data: body.subtitle_enable
        ? { audio: batchWav, subtitle_file: 'https://cdn.example.test/timings.json' }
        : { audio: 'aabb' },
    });
  });

  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 3 });
  const requests = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(requests.map(([, init]) => JSON.parse(init.body).text)).toEqual([
    '甲甲。\n乙乙。',
    ...texts,
  ]);
  const result = await provider.synthesize(
    { text: texts[0]!, lang: 'zh-CN', voice: 'native:narrator', pitch: 1 },
    new AbortController().signal,
  );
  expect([...new Uint8Array(result.audio)]).toEqual([0xaa, 0xbb]);
  expect(fetchMock).toHaveBeenCalledTimes(5);
});

test('keeps a timed emoji in its own sentence when cutting the combined audio', async () => {
  const passages = ['夜。', '🌙 风。'];
  const source = passages.map((text, ordinal) => ({
    text,
    ordinal,
    lang: 'zh-CN',
    label: `0:${ordinal}`,
  }));
  const { downloader, provider } = await setup(source, 20);
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    url.endsWith('timings.json')
      ? Response.json([
          {
            text: '夜。🌙 风。',
            time_begin: 0,
            time_end: 6,
            timestamped_words: [
              { word: '夜', time_begin: 0, time_end: 1 },
              { word: '🌙', time_begin: 2, time_end: 3 },
              { word: '风', time_begin: 4, time_end: 6 },
            ],
          },
        ])
      : Response.json({
          data: { audio: batchWav, subtitle_file: 'https://cdn.example.test/timings.json' },
        }),
  );
  expect((await downloader.download([0])).completed).toEqual([0]);
  const result = await provider.synthesize(
    { text: passages[1]!, lang: 'zh-CN', voice: 'native:narrator', pitch: 1 },
    new AbortController().signal,
  );
  expect([...new Uint8Array(result.audio).slice(44)]).toEqual([51, 0, 68, 0, 85, 0, 102, 0]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('leaves previously cached audio in place and does not batch across its sentence', async () => {
  const { downloader, provider } = await setup();
  fetchMock.mockReset().mockImplementation(async () => Response.json({ data: { audio: 'aabb' } }));
  await provider.synthesize(
    { text: texts[1]!, lang: 'zh-CN', voice: 'native:narrator', pitch: 1 },
    new AbortController().signal,
  );
  fetchMock.mockClear();

  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 2 });
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).text)).toEqual([
    texts[0],
    texts[2],
  ]);
});

test('counts a shared sentence only once when two chapters finish together', async () => {
  const { downloader, store } = await setup(sentences.slice(0, 2));
  const waitForWrites = Promise.withResolvers<void>();
  const put = store.put;
  const write = vi.spyOn(store, 'put').mockImplementation(async (key, result) => {
    await waitForWrites.promise;
    await put(key, result);
  });
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    url.endsWith('timings.json')
      ? Response.json([
          { text: '甲甲。', time_begin: 0, time_end: 2 },
          { text: '乙乙。', time_begin: 4, time_end: 6 },
        ])
      : Response.json({
          data: { audio: batchWav, subtitle_file: 'https://cdn.example.test/timings.json' },
        }),
  );
  const onStored = vi.fn();
  const work = Promise.all([
    downloader.download([0], undefined, undefined, { order: 0, onStored }),
    downloader.download([1], undefined, undefined, { order: 1, onStored }),
  ]);
  try {
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
  } finally {
    waitForWrites.resolve();
    await work;
  }
  expect(write).toHaveBeenCalledTimes(2);
  expect(onStored.mock.calls).toEqual([
    [3, 3],
    [3, 3],
  ]);
});
