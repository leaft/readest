// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

const store = vi.hoisted(() => ({
  updateService: vi.fn(),
  addService: vi.fn(),
  saveCustomTTSServices: vi.fn(),
}));
vi.mock('@/store/customTTSStore', () => ({
  useCustomTTSStore: { getState: () => store },
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));

import CustomTTSServiceEditor from '@/components/settings/CustomTTSServiceEditor';
import type { CustomTTSService } from '@/types/customTTS';

const service: CustomTTSService = {
  id: 's1',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-old',
  model: 'tts-1',
  addedAt: 1,
  updatedAt: 1,
};

afterEach(cleanup);

describe('CustomTTSServiceEditor', () => {
  it('defaults a new OpenAI service to Realtime mini with no HTTP format selector', () => {
    render(<CustomTTSServiceEditor onBack={vi.fn()} />);
    expect(screen.getByLabelText('Model')).toHaveProperty('value', 'gpt-realtime-2.1-mini');
    expect(screen.queryByLabelText('Format')).toBeNull();
  });

  it('saves a cleared API key as empty, so other devices drop it too', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith('s1', expect.objectContaining({ apiKey: '' }));
  });

  it('rejects 51, saves 50, and accepts a blank offline concurrency setting', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    const input = screen.getByLabelText('Offline download concurrency');
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(input, { target: { value: '51' } });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.change(input, { target: { value: '50' } });
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(save);
    expect(store.updateService).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ offlineDownloadConcurrency: 50 }),
    );
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(save);
    expect(store.updateService).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ offlineDownloadConcurrency: undefined }),
    );
  });

  it('saves MP3 and cleared voices explicitly, so other devices change too', () => {
    render(
      <CustomTTSServiceEditor
        service={{ ...service, responseFormat: 'wav', voices: 'Kore' }}
        onBack={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mp3' } });
    fireEvent.change(screen.getByLabelText('Voices'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ responseFormat: 'mp3', voices: '' }),
    );
  });

  it('offers no format for MiMo, which always answers in MP3', () => {
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
  });

  it('names the URL it tried when the test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.openai.com/v1/audio/speech',
    );
  });

  it('names the MiMo chat completions URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.xiaomimimo.com/v1/chat/completions',
    );
  });

  it('suggests a MiniMax speech model when adding a service on an official MiniMax host', () => {
    render(<CustomTTSServiceEditor onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.minimax.io/v1' },
    });

    expect(screen.getByLabelText('Model')).toHaveProperty('value', 'speech-2.8-turbo');
    expect(screen.getByLabelText('Format')).not.toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });
});
