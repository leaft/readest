// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';
import type { CustomTTSService } from '@/types/customTTS';

const { connect, fetchMock, isTauri } = vi.hoisted(() => ({
  connect: vi.fn(),
  fetchMock: vi.fn(),
  isTauri: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-websocket', () => ({ default: { connect } }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/services/environment', () => ({ isTauriAppPlatform: isTauri }));

const service: CustomTTSService = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1/audio/speech',
  apiKey: 'test-project-key',
  model: 'gpt-realtime-2.1-mini',
  instructions: 'Speak softly.',
  addedAt: 1,
  updatedAt: 1,
};
const request = { text: '请朗读这句话。', lang: 'zh-CN', voice: 'openai:marin', pitch: 1 };
const provider = new OpenAICompatibleSpeechProvider(
  () => [service],
  async () => true,
);

let receive: (message: { type: 'Text'; data: string } | { type: 'Close' }) => void;
const send = vi.fn(async (_event: string) => {});
const disconnect = vi.fn(async () => {});
const unlisten = vi.fn();
const socket = {
  send,
  disconnect,
  addListener: (listener: typeof receive) => {
    receive = listener;
    return unlisten;
  },
};
const emit = (event: object) => receive({ type: 'Text', data: JSON.stringify(event) });

beforeEach(() => {
  vi.resetAllMocks();
  isTauri.mockReturnValue(true);
  connect.mockResolvedValue(socket);
  fetchMock.mockImplementation(async () => new Response(new Uint8Array([1, 2])));
});

afterEach(() => vi.unstubAllGlobals());

describe('OpenAI Realtime Read Aloud', () => {
  it('lists Realtime voices without probing the HTTP speech service', async () => {
    const voices = await provider.getAllVoices();
    expect(voices.map((voice) => voice.id)).toContain('openai:marin');
    expect(voices.map((voice) => voice.id)).not.toContain('openai:onyx');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'gpt-realtime-2.1-mini',
    'gpt-realtime-2.1',
  ])('synthesizes text with %s through GA and returns complete PCM as WAV', async (model) => {
    const selected = new OpenAICompatibleSpeechProvider(
      () => [{ ...service, model }],
      async () => true,
    );
    const audio = selected.synthesize(request, new AbortController().signal);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(connect).toHaveBeenCalledWith(`wss://api.openai.com/v1/realtime?model=${model}`, {
      headers: { Authorization: 'Bearer test-project-key' },
    });
    const update = JSON.parse(send.mock.calls[0]![0]);
    expect(update).toMatchObject({
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        audio: { output: { voice: 'marin', format: { type: 'audio/pcm', rate: 24000 } } },
      },
    });
    expect(update.session.instructions).toContain('Speak softly.');
    emit({ type: 'session.updated' });
    expect(JSON.parse(send.mock.calls[1]![0])).toMatchObject({
      type: 'response.create',
      response: {
        conversation: 'none',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: request.text }],
          },
        ],
      },
    });
    emit({ type: 'response.output_audio.delta', delta: 'AQI=' });
    emit({ type: 'response.output_audio.delta', delta: 'AwQ=' });
    emit({ type: 'response.done', response: { status: 'completed' } });

    const result = await audio;
    const view = new DataView(result.audio);
    expect(new TextDecoder().decode(result.audio.slice(0, 4))).toBe('RIFF');
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(new Uint8Array(result.audio.slice(44))).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(result.boundaries).toEqual([]);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects incomplete audio so playback cannot cache a truncated sentence', async () => {
    const audio = provider.synthesize(request, new AbortController().signal);
    void audio.catch(() => {});
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    emit({ type: 'session.updated' });
    emit({ type: 'response.output_audio.delta', delta: 'AQI=' });
    emit({ type: 'response.output_audio.done' });
    emit({ type: 'response.done', response: { status: 'incomplete' } });
    await expect(audio).rejects.toThrow(/incomplete/i);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('closes a native socket whose connection completes after cancellation', async () => {
    let connected!: (value: typeof socket) => void;
    connect.mockImplementation(() => new Promise((resolve) => (connected = resolve)));
    const controller = new AbortController();
    const audio = provider.synthesize(request, controller.signal);
    void audio.catch(() => {});
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    controller.abort();
    await expect(audio).rejects.toMatchObject({ name: 'AbortError' });
    connected(socket);
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
  });

  it('exchanges a project key for a short-lived token before connecting on the web', async () => {
    isTauri.mockReturnValue(false);
    fetchMock.mockImplementation(async () => Response.json({ value: 'test-client-secret' }));
    const close = vi.fn();
    const browserSocket: {
      onopen: (() => void) | null;
      onmessage: ((event: MessageEvent<string>) => void) | null;
      send: typeof send;
      close: typeof close;
    } = {
      onopen: null,
      onmessage: null,
      send,
      close,
    };
    const webSocket = vi.fn(function () {
      return browserSocket;
    });
    vi.stubGlobal('WebSocket', webSocket);

    const controller = new AbortController();
    const audio = provider.synthesize(request, controller.signal);
    const handled = audio.catch((error: unknown) => error);
    try {
      await vi.waitFor(() =>
        expect(webSocket).toHaveBeenCalledWith(
          'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini',
          ['realtime', 'openai-insecure-api-key.test-client-secret'],
        ),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.openai.com/v1/realtime/client_secrets',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer test-project-key' }),
        }),
      );
      browserSocket.onopen?.();
      for (const event of [
        { type: 'session.updated' },
        { type: 'response.output_audio.delta', delta: 'AQI=' },
        { type: 'response.done', response: { status: 'completed' } },
      ]) {
        browserSocket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }));
      }
      expect(new Uint8Array((await audio).audio.slice(44))).toEqual(new Uint8Array([1, 2]));
    } finally {
      controller.abort();
      await handled;
    }
    expect(close).toHaveBeenCalledOnce();
  });
});
