import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBookDataStore } from '@/store/bookDataStore';
import { useTranslation } from '@/hooks/useTranslation';
import type { TTSController } from '@/services/tts/TTSController';
import {
  chapterDownloadStatus,
  chapterSections,
  deriveDownloadChapters,
  DownloadChapter,
  SectionCacheStatus,
} from '@/services/tts/downloadChapters';
import type { TTSDownloadItem } from '@/store/ttsDownloadStore';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';
import { ttsDownloadManager } from '@/services/tts/ttsDownloadManager';
import { getBookHashFromKey } from '@/services/tts/TTSSessionManager';

export interface UseTTSDownloadsResult {
  supported: boolean;
  chapters: DownloadChapter[];
  statuses: Map<number, SectionCacheStatus>;
  cacheBytes: number;
  clearing: boolean;
  clearError?: boolean;
  // This book's queue rows (pending/in_progress/failed); completed chapters
  // leave the queue and surface through the cache-status badges instead.
  items: TTSDownloadItem[];
  itemFor: (chapter: DownloadChapter) => TTSDownloadItem | undefined;
  downloadChapter: (chapter: DownloadChapter) => void;
  downloadAll: () => void;
  cancelChapter: (chapter: DownloadChapter) => void;
  cancelAll: () => void;
  clearDownloads: (chapter?: DownloadChapter) => Promise<void>;
  statusOf: (chapter: DownloadChapter) => 'none' | 'partial' | 'complete';
  refresh: () => Promise<void>;
}

interface CacheSnapshot {
  bookHash: string;
  voiceId?: string;
  statuses: Map<number, SectionCacheStatus>;
  completed?: ReadonlyMap<number, SectionCacheStatus>;
}

// Orchestrates the podcast download surface: derives chapters from the TOC,
// reads per-section cache status, and drives the persistent per-book queue
// (ttsDownloadStore + ttsDownloadManager). Everything is off the playback
// path; a download can run while the user listens.
export const useTTSDownloads = (
  bookKey: string,
  getController: () => TTSController | null,
  isOpen: boolean,
  // The session's clients are initialized, so its engine and voice are
  // chosen: a download started earlier would use the default engine.
  clientsReady: boolean,
  voiceId?: string,
): UseTTSDownloadsResult => {
  const _ = useTranslation();
  const getBookData = useBookDataStore((s) => s.getBookData);
  const [chapters, setChapters] = useState<DownloadChapter[]>([]);
  const [cacheSnapshot, setCacheSnapshot] = useState<CacheSnapshot>();
  const [cacheBytes, setCacheBytes] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(false);
  const clearingRef = useRef(false);
  const refreshGeneration = useRef(0);
  const bookHash = getBookHashFromKey(bookKey);

  const controller = getController();
  const supported = !!controller?.canDownload();

  const allItems = useTTSDownloadStore((state) => state.items);
  const completed = useTTSDownloadStore((state) => state.completedSections[bookHash]);
  const items = useMemo(
    () => Object.values(allItems).filter((item) => item.bookHash === bookHash),
    [allItems, bookHash],
  );
  const statuses = useMemo(() => {
    const snapshot =
      cacheSnapshot?.bookHash === bookHash && cacheSnapshot.voiceId === voiceId
        ? cacheSnapshot
        : undefined;
    const saved = snapshot?.statuses ?? new Map<number, SectionCacheStatus>();
    if (!completed || completed === snapshot?.completed) return saved;

    // A finished chapter leaves the queue before a book-wide read can return.
    // Apply only confirmations newer than the start of that read, so a fresh
    // disk result can still detect deleted files or a changed voice.
    const current = new Map(saved);
    for (const [section, status] of completed) {
      if (status !== snapshot?.completed?.get(section)) current.set(section, status);
    }
    return current;
  }, [bookHash, voiceId, cacheSnapshot, completed]);

  // Bind the book to the manager while a download-capable session is live so
  // queued items — including rows restored from a previous session — process.
  useEffect(() => {
    if (!supported || !clientsReady) return;
    ttsDownloadManager.attachController(bookHash, getController);
    return () => ttsDownloadManager.detachController(bookHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported, clientsReady, bookHash]);

  useEffect(() => {
    let cancelled = false;
    setChapters([]);
    if (!controller) return;
    const toc = getBookData(bookKey)?.bookDoc?.toc ?? [];
    const view = controller.view;
    const sectionCount = view?.book?.sections?.length ?? 0;
    if (!sectionCount) return;
    // PDF destinations resolve asynchronously; never start this work during render.
    void deriveDownloadChapters(
      toc,
      async (href) => {
        try {
          return (await view.resolveNavigation(href))?.index ?? null;
        } catch {
          return null;
        }
      },
      sectionCount,
      (n) => _('Section {{index}}', { index: n }),
    ).then((nextChapters) => {
      if (!cancelled) setChapters(nextChapters);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, controller, isOpen]);

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    const ctrl = getController();
    if (!ctrl) return;
    const completed = useTTSDownloadStore.getState().completedSections[bookHash];
    const [nextStatuses, bytes] = await Promise.all([
      ctrl.getSectionCacheStatuses(),
      ctrl.getCacheBytes(),
    ]);
    if (generation !== refreshGeneration.current) return;
    setCacheSnapshot({ bookHash, voiceId, statuses: nextStatuses, completed });
    setCacheBytes(bytes);
  }, [bookHash, getController, voiceId]);

  // Reconcile after queue and completion changes without re-reading the cache
  // on progress-only updates.
  const itemSnapshot = items.map((item) => `${item.id}:${item.status}`).join('|');
  useEffect(() => {
    if (isOpen) void refresh();
  }, [isOpen, refresh, itemSnapshot, completed]);

  const itemFor = useCallback(
    (chapter: DownloadChapter) =>
      useTTSDownloadStore.getState().itemForChapter(bookHash, chapter.key),
    [bookHash],
  );

  const downloadChapter = useCallback(
    (chapter: DownloadChapter) => {
      if (!clearingRef.current) ttsDownloadManager.queueChapter(bookHash, chapter);
    },
    [bookHash],
  );

  const downloadAll = useCallback(() => {
    if (clearingRef.current) return;
    ttsDownloadManager.queueAll(
      bookHash,
      chapters.filter((c) => chapterDownloadStatus(c, statuses) !== 'complete'),
    );
  }, [bookHash, chapters, statuses]);

  const cancelChapter = useCallback(
    (chapter: DownloadChapter) => {
      const item = useTTSDownloadStore.getState().itemForChapter(bookHash, chapter.key);
      if (item) ttsDownloadManager.cancelItem(item.id);
    },
    [bookHash],
  );

  const cancelAll = useCallback(() => {
    void ttsDownloadManager.removeBook(bookHash);
  }, [bookHash]);

  const clearDownloads = useCallback(
    async (chapter?: DownloadChapter) => {
      if (clearingRef.current) return;
      clearingRef.current = true;
      setClearing(true);
      setClearError(false);
      const sections = chapter && chapterSections(chapter);
      try {
        if (!(sections && (await ttsDownloadManager.clearAttachedSections(bookHash, sections)))) {
          const ctrl = getController();
          if (!ctrl) throw new Error('No offline audio controller');
          if (sections) {
            await ttsDownloadManager.removeBook(bookHash, sections);
            await ctrl.clearDownloads(sections);
          } else {
            const attempted = ttsDownloadManager.attemptedSections(bookHash);
            await ttsDownloadManager.removeBook(bookHash);
            await ctrl.clearDownloads();
            if (attempted.length) await ctrl.clearDownloads(attempted);
          }
          useTTSDownloadStore.getState().forgetCompleted(bookHash, sections);
        }
        await refresh();
      } catch (error) {
        console.warn('Failed to clear offline audio', error);
        setClearError(true);
      } finally {
        clearingRef.current = false;
        setClearing(false);
      }
    },
    [bookHash, getController, refresh],
  );

  const statusOf = useCallback(
    (chapter: DownloadChapter) => chapterDownloadStatus(chapter, statuses),
    [statuses],
  );

  return {
    supported,
    chapters,
    statuses,
    cacheBytes,
    clearing,
    clearError,
    items,
    itemFor,
    downloadChapter,
    downloadAll,
    cancelChapter,
    cancelAll,
    clearDownloads,
    statusOf,
    refresh,
  };
};
