// @vitest-environment happy-dom
import { bookDataStoreHooks } from '@/__tests__/helpers/book-data-store-mock';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TTSController } from '@/services/tts/TTSController';
import type { SectionCacheStatus } from '@/services/tts/downloadChapters';
import { TTSDownloadManager } from '@/services/tts/ttsDownloadManager';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';

const mocks = vi.hoisted(() => ({
  attachController: vi.fn(),
  detachController: vi.fn(),
  queueChapter: vi.fn(),
  queueAll: vi.fn(),
  cancelItem: vi.fn(),
  removeBook: vi.fn(),
  clearAttachedSections: vi.fn(),
  attemptedSections: vi.fn<() => number[]>(() => []),
  getBookData: vi.fn(),
}));

vi.mock('@/services/tts/ttsDownloadManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/tts/ttsDownloadManager')>()),
  ttsDownloadManager: {
    attachController: mocks.attachController,
    detachController: mocks.detachController,
    queueChapter: mocks.queueChapter,
    queueAll: mocks.queueAll,
    cancelItem: mocks.cancelItem,
    removeBook: mocks.removeBook,
    clearAttachedSections: mocks.clearAttachedSections,
    attemptedSections: mocks.attemptedSections,
  },
}));

vi.mock('@/services/tts/TTSSessionManager', () => ({
  getBookHashFromKey: (bookKey: string) => bookKey.split('-')[0]!,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/store/bookDataStore', () => ({
  ...bookDataStoreHooks(() => ({ getBookData: mocks.getBookData })),
}));

import { useTTSDownloads } from '@/app/reader/hooks/useTTSDownloads';

const makeController = (getStatuses: () => Map<number, SectionCacheStatus>) =>
  ({
    canDownload: () => true,
    view: {
      book: { sections: [{}] },
      resolveNavigation: () => null,
    },
    getSectionCacheStatuses: vi.fn(async () => getStatuses()),
    getCacheBytes: vi.fn(async () => 0),
    clearDownloads: vi.fn().mockResolvedValue(undefined),
  }) as unknown as TTSController;

describe('useTTSDownloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTTSDownloadStore.setState({ items: {}, completedSections: {} });
    mocks.getBookData.mockReturnValue({ bookDoc: { toc: [] } });
  });

  afterEach(() => {
    cleanup();
    useTTSDownloadStore.setState({ items: {}, completedSections: {} });
  });

  test('awaits asynchronous PDF chapter destinations and skips rejected links', async () => {
    const controller = makeController(() => new Map());
    Object.assign(controller.view, {
      book: { sections: [{}, {}, {}] },
      resolveNavigation: async (href: string) => {
        const index = JSON.parse(href) as number;
        return { index };
      },
    });
    mocks.getBookData.mockReturnValue({
      bookDoc: {
        toc: [
          { label: 'First', href: '0' },
          { label: 'Broken', href: '' },
          { label: 'Last', href: '2' },
        ],
      },
    });
    const getController = () => controller;
    const { result } = renderHook(() => useTTSDownloads('bookhash', getController, false, true));

    await waitFor(() =>
      expect(result.current.chapters.map((c) => [c.label, c.startSection, c.endSection])).toEqual([
        ['First', 0, 2],
        ['Last', 2, 3],
      ]),
    );
  });

  test('falls back to section rows when every asynchronous destination fails', async () => {
    const controller = makeController(() => new Map());
    Object.assign(controller.view, {
      resolveNavigation: async () => {
        throw new Error('Invalid destination');
      },
    });
    mocks.getBookData.mockReturnValue({ bookDoc: { toc: [{ label: 'Broken', href: '' }] } });
    const { result } = renderHook(() => useTTSDownloads('bookhash', () => controller, false, true));
    await waitFor(() =>
      expect(result.current.chapters[0]).toMatchObject({
        key: 'section-0',
        startSection: 0,
        endSection: 1,
      }),
    );
    await act(async () => {});
  });

  test('does not publish chapter destinations from a previous book', async () => {
    const oldController = makeController(() => new Map());
    const newController = makeController(() => new Map());
    let finishOld: (value: { index: number }) => void = () => {};
    Object.assign(oldController.view, {
      resolveNavigation: () =>
        new Promise<{ index: number }>((resolve) => {
          finishOld = resolve;
        }),
    });
    Object.assign(newController.view, { resolveNavigation: async () => ({ index: 0 }) });
    mocks.getBookData.mockImplementation((key: string) => ({
      bookDoc: { toc: [{ label: key, href: '0' }] },
    }));
    const { result, rerender } = renderHook(
      ({ key, controller }) => useTTSDownloads(key, () => controller, false, true),
      { initialProps: { key: 'old', controller: oldController } },
    );
    rerender({ key: 'new', controller: newController });
    await waitFor(() => expect(result.current.chapters[0]?.label).toBe('new'));

    await act(async () => {
      finishOld({ index: 0 });
    });

    expect(result.current.chapters[0]?.label).toBe('new');
  });

  test('resumes queued downloads only once the session picked its engine', async () => {
    const controller = makeController(() => new Map());
    const getController = () => controller;
    const { rerender } = renderHook(
      ({ ready }) => useTTSDownloads('bookhash', getController, false, ready),
      { initialProps: { ready: false } },
    );
    // Before the clients initialize, the controller would download with its
    // default engine, not the voice the session is about to read with.
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.attachController).not.toHaveBeenCalled();
    rerender({ ready: true });
    await waitFor(() =>
      expect(mocks.attachController).toHaveBeenCalledWith('bookhash', getController),
    );
  });

  test('uses the stable book hash for persisted rows and every manager operation', async () => {
    const controller = makeController(() => new Map());
    const getController = () => controller;
    useTTSDownloadStore.getState().enqueue(
      {
        key: 'section-0',
        label: 'Section 1',
        depth: 0,
        startSection: 0,
        endSection: 1,
      },
      'bookhash',
    );

    const { result, unmount } = renderHook(() =>
      useTTSDownloads('bookhash-reader-session', getController, false, true),
    );

    await waitFor(() =>
      expect(mocks.attachController).toHaveBeenCalledWith('bookhash', getController),
    );
    expect(result.current.items).toHaveLength(1);
    await waitFor(() => expect(result.current.chapters).toHaveLength(1));

    act(() => result.current.downloadChapter(result.current.chapters[0]!));
    expect(mocks.queueChapter).toHaveBeenCalledWith('bookhash', result.current.chapters[0]);

    act(() => result.current.cancelChapter(result.current.chapters[0]!));
    expect(mocks.cancelItem).toHaveBeenCalledWith('bookhash:section-0');

    act(() => result.current.cancelAll());
    expect(mocks.removeBook).toHaveBeenCalledWith('bookhash');

    unmount();
    expect(mocks.detachController).toHaveBeenCalledWith('bookhash');
  });

  test('refreshes cache status when the final queue row is removed', async () => {
    let statuses = new Map<number, SectionCacheStatus>();
    const controller = makeController(() => statuses);
    const getController = () => controller;
    useTTSDownloadStore.getState().enqueue(
      {
        key: 'section-0',
        label: 'Section 1',
        depth: 0,
        startSection: 0,
        endSection: 1,
      },
      'bookhash',
    );

    const { result } = renderHook(() => useTTSDownloads('bookhash', getController, true, true));
    await waitFor(() => expect(controller.getSectionCacheStatuses).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.chapters).toHaveLength(1));
    expect(result.current.statusOf(result.current.chapters[0]!)).toBe('none');

    statuses = new Map([[0, { total: 1, recorded: 1, packed: true, pinned: true, active: false }]]);
    act(() => useTTSDownloadStore.getState().removeItem('bookhash:section-0'));

    await waitFor(() =>
      expect(result.current.statusOf(result.current.chapters[0]!)).toBe('complete'),
    );
  });

  test('shows a saved chapter as complete while the book-wide cache refresh is still pending', async () => {
    const partial = { total: 55, recorded: 20, packed: false, pinned: false, active: true };
    const packed = { ...partial, recorded: 55, packed: true };
    const finished = { ...packed, pinned: true, active: false };
    const allowPack = Promise.withResolvers<void>();
    const allowRefresh = Promise.withResolvers<void>();
    let disk = partial;
    let slowRefresh = false;
    const controller = makeController(() => new Map());
    Object.assign(controller, {
      getTTSDownloader: () => ({
        parallelChapters: true,
        download: async (
          _sections: number[],
          report: (progress: { sectionIndex: number; done: number; total: number }) => void,
        ) => {
          report({ sectionIndex: 0, done: 55, total: 55 });
          await allowPack.promise;
          disk = packed;
        },
      }),
      beginDownloadSections: vi.fn(async () => {}),
      completeDownloadSections: vi.fn(async () => {
        disk = finished;
      }),
    });
    vi.mocked(controller.getSectionCacheStatuses).mockImplementation(async (sections) => {
      if (!sections && slowRefresh) await allowRefresh.promise;
      return new Map([[0, disk]]);
    });
    const getController = () => controller;
    const manager = new TTSDownloadManager();
    const { result } = renderHook(() => useTTSDownloads('bookhash', getController, true, true));
    try {
      await waitFor(() => expect(result.current.chapters).toHaveLength(1));
      const chapter = result.current.chapters[0]!;
      await waitFor(() => expect(result.current.statusOf(chapter)).toBe('partial'));
      act(() => {
        manager.attachController('bookhash', getController);
        manager.queueChapter('bookhash', chapter);
      });
      await waitFor(() => expect(result.current.itemFor(chapter)?.done).toBe(55));
      expect(result.current.statusOf(chapter)).toBe('partial');

      slowRefresh = true;
      await act(async () => allowPack.resolve());

      expect(disk).toBe(finished);
      expect(result.current.itemFor(chapter)).toBeUndefined();
      expect(result.current.statusOf(chapter)).toBe('complete');

      await act(async () => allowRefresh.resolve());
      expect(result.current.statusOf(chapter)).toBe('complete');

      disk = { ...partial, active: false };
      await act(async () => result.current.refresh());
      expect(result.current.statusOf(chapter)).toBe('partial');
    } finally {
      await act(async () => {
        allowPack.resolve();
        allowRefresh.resolve();
      });
      manager.detachController('bookhash');
      localStorage.removeItem('readest_tts_download_queue');
    }
  });

  test('clears a failed chapter through the live cache without cancelling the book', async () => {
    const controller = makeController(() => new Map());
    const getController = () => controller;
    mocks.clearAttachedSections.mockResolvedValueOnce(true);
    const { result } = renderHook(() => useTTSDownloads('bookhash', getController, false, true));
    await waitFor(() => expect(result.current.chapters).toHaveLength(1));

    await act(async () => result.current.clearDownloads(result.current.chapters[0]!));

    expect(mocks.clearAttachedSections).toHaveBeenCalledWith('bookhash', [0]);
    expect(mocks.removeBook).not.toHaveBeenCalled();
    expect(controller.getSectionCacheStatuses).toHaveBeenCalledTimes(1);
  });

  test('ignores an older cache refresh that resolves after a newer one', async () => {
    const controller = makeController(() => new Map());
    let resolveOlder: (statuses: Map<number, SectionCacheStatus>) => void = () => {};
    let resolveNewer: (statuses: Map<number, SectionCacheStatus>) => void = () => {};
    vi.mocked(controller.getSectionCacheStatuses)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOlder = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNewer = resolve;
          }),
      );
    const { result } = renderHook(() => useTTSDownloads('bookhash', () => controller, false, true));

    let older: Promise<void> = Promise.resolve();
    let newer: Promise<void> = Promise.resolve();
    act(() => {
      older = result.current.refresh();
      newer = result.current.refresh();
    });
    resolveNewer(
      new Map([[0, { total: 1, recorded: 1, packed: true, pinned: true, active: false }]]),
    );
    await act(async () => newer);
    expect(result.current.statusOf(result.current.chapters[0]!)).toBe('complete');

    resolveOlder(new Map());
    await act(async () => older);
    expect(result.current.statusOf(result.current.chapters[0]!)).toBe('complete');
  });

  test('clear downloads cancels the queue, clears pinned audio, and refreshes badges', async () => {
    const controller = makeController(() => new Map());
    const getController = () => controller;
    const { result } = renderHook(() =>
      useTTSDownloads('bookhash-reader-session', getController, false, true),
    );

    let finishCancellation: () => void = () => {};
    mocks.removeBook.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishCancellation = resolve;
      }),
    );

    let clearing: Promise<void> = Promise.resolve();
    act(() => {
      clearing = result.current.clearDownloads();
    });
    expect(result.current.clearing).toBe(true);
    expect(controller.clearDownloads).not.toHaveBeenCalled();
    act(() => result.current.downloadChapter(result.current.chapters[0]!));
    expect(mocks.queueChapter).not.toHaveBeenCalled();

    finishCancellation();
    await act(async () => clearing);

    expect(mocks.removeBook).toHaveBeenCalledWith('bookhash');
    expect(controller.clearDownloads).toHaveBeenCalledTimes(1);
    expect(controller.getSectionCacheStatuses).toHaveBeenCalledTimes(1);
    expect(result.current.clearing).toBe(false);
  });

  test('clear all recovers the legacy failed chapter range before removing the queue', async () => {
    const controller = makeController(() => new Map());
    const getController = () => controller;
    mocks.attemptedSections.mockReturnValueOnce([2, 3]);
    const { result } = renderHook(() =>
      useTTSDownloads('bookhash-reader-session', getController, false, true),
    );

    await act(async () => result.current.clearDownloads());

    expect(mocks.attemptedSections).toHaveBeenCalledBefore(mocks.removeBook);
    expect(controller.clearDownloads).toHaveBeenNthCalledWith(1);
    expect(controller.clearDownloads).toHaveBeenNthCalledWith(2, [2, 3]);
  });
});
