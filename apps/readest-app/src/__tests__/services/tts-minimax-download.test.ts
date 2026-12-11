// @vitest-environment happy-dom
import { expect, test, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import '@/services/environment';
import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import { TTSDownloader } from '@/services/tts/TTSDownloader';
import {
  CachingProvider,
  type CachedSpeechBatch,
  type TTSCacheEntry,
} from '@/services/tts/providers/cache';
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
  const marks = new Map<number, Map<number, string>>();
  const record = (section: number, ordinal: number, key: string) => {
    const mapping = marks.get(section) ?? new Map<number, string>();
    mapping.set(ordinal, key);
    marks.set(section, mapping);
  };
  const store = {
    get: async (key: string) => entries.get(key) ?? null,
    put: async (key: string, entry: TTSCacheEntry) => {
      entries.set(key, entry);
    },
    cachedKeys: async (keys: string[]) => new Set(keys.filter((key) => entries.has(key))),
    async getSectionBatches(section: number) {
      const batches = new Map<string, CachedSpeechBatch>();
      for (const [ordinal, key] of marks.get(section) ?? []) {
        const sourceKeys = entries.get(key)?.batchKeys;
        if (!sourceKeys) continue;
        const batch = batches.get(key) ?? { key, marks: [], sourceKeys };
        batch.marks.push({ ordinal, label: source[ordinal]!.label });
        batches.set(key, batch);
      }
      return [...batches.values()];
    },
    recordMarkKeys: vi.fn(async (section: number, updates: { ordinal: number; key: string }[]) => {
      updates.forEach(({ ordinal, key }) => record(section, ordinal, key));
    }),
    recordMarkKey: vi.fn(async (section: number, ordinal: number, key: string) =>
      record(section, ordinal, key),
    ),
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

test('saves one whole audio batch without requesting subtitles or resynthesizing its sentences', async () => {
  const { downloader, provider } = await setup();
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('timings.json')) {
      return Response.json([
        { text: 'This is not the requested text.', time_begin: 0, time_end: 5 },
      ]);
    }
    const body = JSON.parse(String(init?.body));
    return Response.json({
      data: body.text.includes('\n')
        ? { audio: batchWav, subtitle_file: 'https://cdn.example.test/timings.json' }
        : { audio: 'aabb' },
    });
  });

  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 3 });
  const requests = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(requests.map(([, init]) => JSON.parse(init.body).text)).toEqual([
    '甲甲。\n乙乙。',
    '丙丙。',
  ]);
  expect(requests.every(([, init]) => !JSON.parse(init.body).subtitle_enable)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);

  const [batch] = await provider.getSectionBatches(0);
  expect(batch?.marks.map(({ ordinal }) => ordinal)).toEqual([0, 1]);
  const result = await provider.readBatch(batch!.key);
  expect([...new Uint8Array(result!.audio).slice(44)]).toEqual([
    17, 0, 34, 0, 51, 0, 68, 0, 85, 0, 102, 0,
  ]);
  fetchMock.mockClear();
  expect(await downloader.download([0])).toMatchObject({ completed: [0], synthesized: 0 });
  expect(fetchMock).not.toHaveBeenCalled();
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

test('counts a shared batch only once when two chapters finish together', async () => {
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
  expect(write).toHaveBeenCalledTimes(1);
  expect(onStored.mock.calls).toEqual([[6, undefined]]);
});
