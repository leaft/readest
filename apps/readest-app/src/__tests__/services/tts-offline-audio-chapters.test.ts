// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import { loadOfflineAudioChapters } from '@/services/tts/offlineAudioChapters';

const status = { pinned: true, packed: true, active: false, total: 1, recorded: 1 };
vi.mock('@/services/tts/TTSSessionManager', () => ({
  asTTSController: () => null,
  ttsSessionManager: { getSessionByHash: () => null },
}));
vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  readBookTTSDownloadStatuses: async (_service: AppService, bookHash: string) =>
    bookHash === 'partial'
      ? new Map([[3, { ...status, pinned: false, packed: false, partialDownload: true }]])
      : new Map([
          [3, status],
          [4, status],
        ]),
}));

const sectionLabel = (index: number) => `Section ${index}`;

test('resolves existing EPUB downloads to their chapter titles without starting a reader', async () => {
  const raw = readFileSync(resolve(__dirname, '../fixtures/data/sample-alice.epub'));
  const file = new File([new Uint8Array(raw)], 'sample-alice.epub');
  const appService = {
    loadBookContent: async () => ({ file }),
    loadBookNav: async () => null,
  } as unknown as AppService;
  const book = { hash: 'book', filePath: 'sample-alice.epub' } as Book;

  const chapters = await loadOfflineAudioChapters(appService, 'book', book, sectionLabel);
  expect(chapters.map(({ label, complete }) => [label, complete])).toEqual([
    ['Chapter 1 - Down the Rabbit Hole', true],
    ['Chapter 2 - The Pool of Tears', true],
  ]);
});

test('keeps existing downloads manageable after the book file is gone', async () => {
  const chapters = await loadOfflineAudioChapters(
    {} as AppService,
    'book',
    undefined,
    sectionLabel,
  );
  expect(chapters.map(({ label }) => label)).toEqual(['Section 4', 'Section 5']);
});

test('shows a partial download after a failed or cancelled attempt has released its pin', async () => {
  const chapters = await loadOfflineAudioChapters(
    {} as AppService,
    'partial',
    undefined,
    sectionLabel,
  );
  expect(chapters.map(({ label, complete }) => [label, complete])).toEqual([['Section 4', false]]);
});
