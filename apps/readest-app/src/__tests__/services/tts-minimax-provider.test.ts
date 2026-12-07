// @vitest-environment node
import { expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';
import { SpeechSynthesisFatalError } from '@/services/tts/providers/types';
import type { CustomTTSService } from '@/types/customTTS';

const service: CustomTTSService = {
  id: 'minimax',
  name: 'MiniMax',
  baseUrl: 'https://api.minimax.cn/v1/t2a_v2/?GroupId=test-group',
  apiKey: 'test-key',
  model: 'speech-2.8-turbo',
  voices: 'ttv-my-narrator',
  addedAt: 1,
  updatedAt: 1,
};

const synthesize = (config: CustomTTSService) =>
  provider(config).synthesize(
    { lang: 'zh-CN', text: '请读这一句。', voice: 'minimax:ttv-my-narrator', pitch: 1 },
    new AbortController().signal,
  );

const provider = (config: CustomTTSService) =>
  new OpenAICompatibleSpeechProvider(
    () => [config],
    async () => true,
  );

it('sends a custom voice to the native MiniMax HTTP endpoint and returns decoded audio', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio: '0080ff' } }),
  );

  const result = await synthesize(service);

  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe('https://api.minimax.cn/v1/t2a_v2?GroupId=test-group');
  expect(init.headers.Authorization).toBe('Bearer test-key');
  expect(JSON.parse(init.body)).toEqual({
    model: 'speech-2.8-turbo',
    text: '请读这一句。',
    stream: false,
    voice_setting: { voice_id: 'ttv-my-narrator' },
    audio_setting: { format: 'mp3' },
    language_boost: 'auto',
    output_format: 'hex',
  });
  expect([...new Uint8Array(result.audio)]).toEqual([0, 128, 255]);
});

it('reports an invalid official key even when MiniMax responds with HTTP 200', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ base_resp: { status_code: 2049, status_msg: 'invalid api key test-key' } }),
  );

  const result = synthesize(service);

  await expect(result).rejects.toBeInstanceOf(SpeechSynthesisFatalError);
  await expect(result).rejects.toThrow('MiniMax 2049: invalid api key [redacted]');
});

it('offers Mandarin presets for the official service before any synthesis request', async () => {
  const voices = await provider({ ...service, voices: undefined }).getAllVoices();

  expect(voices.map(({ id, lang }) => [id, lang])).toEqual([
    ['minimax:male-qn-qingse', 'zh-CN'],
    ['minimax:female-shaonv', 'zh-CN'],
  ]);
});

it('accepts an official regional base URL and requests WAV when selected', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio: '52494646' } }),
  );

  const result = await synthesize({
    ...service,
    baseUrl: 'https://api-bj.minimaxi.com/v1/',
    responseFormat: 'wav',
  });

  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe('https://api-bj.minimaxi.com/v1/t2a_v2');
  expect(JSON.parse(init.body).audio_setting).toEqual({ format: 'wav' });
  expect(new TextDecoder().decode(result.audio)).toBe('RIFF');
});

it('rejects incomplete or malformed native audio instead of returning it for playback', async () => {
  for (const data of [
    { status: 1, audio: 'abcd' },
    { status: 2, audio: '0x' },
  ]) {
    fetchMock.mockResolvedValueOnce(Response.json({ base_resp: { status_code: 0 }, data }));
    await expect(synthesize(service)).rejects.toThrow('MiniMax returned no complete audio');
  }
});

it('retains the OpenAI speech schema when a gateway provides the same MiniMax model', async () => {
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([7, 8])));

  const result = await synthesize({ ...service, baseUrl: 'https://api.minimax.cn.example.com/v1' });

  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe('https://api.minimax.cn.example.com/v1/audio/speech');
  expect(JSON.parse(init.body)).toMatchObject({
    model: 'speech-2.8-turbo',
    input: '请读这一句。',
    voice: 'ttv-my-narrator',
  });
  expect([...new Uint8Array(result.audio)]).toEqual([7, 8]);
});
