// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appService: {},
  library: [{ title: 'Fixture book', hash: 'fixture' }],
  list: vi.fn(async () => new Map([['fixture', 49000]])),
  sections: vi.fn(async () => [
    { key: 'a', label: 'Alpha', startSection: 2, endSection: 4, depth: 0, complete: true },
    { key: 'b', label: 'Beta', startSection: 4, endSection: 5, depth: 0, complete: true },
  ]),
  clear: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: mocks.appService }) }));
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: (select: (state: typeof mocks) => unknown) => select(mocks),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (text: string, values?: Record<string, string>) =>
    text.replace(/{{(\w+)}}/g, (_match, key) => values?.[key] ?? ''),
}));
vi.mock('@/components/Dialog', () => ({
  default: ({ children }: { children: ReactNode }) => <div role='dialog'>{children}</div>,
}));
vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  listBookTTSDownloads: mocks.list,
  clearBookTTSDownloads: mocks.clear,
}));
vi.mock('@/services/tts/offlineAudioChapters', () => ({
  loadOfflineAudioChapters: mocks.sections,
}));
vi.mock('@/services/tts/ttsDownloadManager', () => ({
  ttsDownloadManager: {
    removeBook: mocks.cancel,
    clearAttachedSections: vi.fn().mockResolvedValue(false),
  },
}));
vi.mock('@/services/tts/TTSSessionManager', () => ({
  ttsSessionManager: { stopBook: mocks.stop },
}));

import {
  OfflineAudioWindow,
  showOfflineAudioWindow,
} from '@/app/library/components/OfflineAudioWindow';

afterEach(cleanup);

test('shows the saved episodes in the library and deletes one without opening the reader', async () => {
  render(<OfflineAudioWindow />);
  act(() => void showOfflineAudioWindow());
  fireEvent.click(await screen.findByRole('button', { name: 'Fixture book' }));
  expect(await screen.findByText('Alpha')).toBeTruthy();
  expect(screen.getByText('Beta')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Delete offline audio for Alpha' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

  await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
  expect(screen.getByText('Beta')).toBeTruthy();
  expect(mocks.clear).toHaveBeenCalledWith(mocks.appService, 'fixture', [2, 3]);
  expect(mocks.cancel).toHaveBeenCalledWith('fixture', [2, 3]);
  fireEvent.click(screen.getByRole('button', { name: 'Go Back' }));
  expect(await screen.findByRole('button', { name: 'Fixture book' })).toBeTruthy();
});
