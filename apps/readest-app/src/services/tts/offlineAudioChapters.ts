import type { BookDoc, TOCItem } from '@/libs/document';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import type { ClosableFile } from '@/utils/file';
import { isAbsEbook } from '@/utils/audiobook';
import { isBookNavCacheCurrent } from '@/services/nav';
import { chapterDownloadStatus, chapterSections, deriveDownloadChapters } from './downloadChapters';
import type { DownloadChapter, SectionCacheStatus } from './downloadChapters';
import { readBookTTSDownloadStatuses } from './providers/bookCacheStore';

export interface OfflineAudioChapter extends DownloadChapter {
  complete: boolean;
}

const hasDownload = (status: SectionCacheStatus) =>
  status.pinned || status.active || status.partialDownload;

export const downloadedChapterRows = (
  chapters: DownloadChapter[],
  statuses: Map<number, SectionCacheStatus>,
  sectionLabel: (index: number) => string,
): OfflineAudioChapter[] => {
  const pending = new Set(
    [...statuses].filter(([, status]) => hasDownload(status)).map(([section]) => section),
  );
  const rows: OfflineAudioChapter[] = [];
  for (const chapter of chapters) {
    const saved = chapterSections(chapter).filter((section) => pending.has(section));
    if (!saved.length) continue;
    for (const section of saved) pending.delete(section);
    rows.push({ ...chapter, complete: chapterDownloadStatus(chapter, statuses) === 'complete' });
  }
  // The book file can be absent, or a saved section can lie before the
  // first TOC entry. Its download is still visible and removable.
  for (const section of pending) {
    rows.push({
      key: `section-${section}`,
      label: sectionLabel(section + 1),
      depth: 0,
      startSection: section,
      endSection: section + 1,
      complete: !!statuses.get(section)?.packed && !!statuses.get(section)?.pinned,
    });
  }
  return rows.sort((a, b) => a.startSection - b.startSection);
};

const chaptersFromDoc = (
  doc: BookDoc & {
    resolveHref?(
      href: string,
    ): { index: number } | null | undefined | Promise<{ index: number } | null | undefined>;
  },
  toc: TOCItem[],
  sectionLabel: (index: number) => string,
): Promise<DownloadChapter[]> =>
  deriveDownloadChapters(
    toc,
    async (href) => {
      const match = href.startsWith('epubcfi(')
        ? doc.resolveCFI?.(href)
        : await doc.resolveHref?.(href);
      return match?.index ?? null;
    },
    doc.sections.length,
    sectionLabel,
  );

export const loadOfflineAudioChapters = async (
  appService: AppService,
  bookHash: string,
  book: Book | undefined,
  sectionLabel: (index: number) => string,
): Promise<OfflineAudioChapter[]> => {
  const { asTTSController, ttsSessionManager } = await import('./TTSSessionManager');
  const live = asTTSController(ttsSessionManager.getSessionByHash(bookHash)?.controller);
  const statuses = await (live?.getOfflineAudioStatuses() ??
    readBookTTSDownloadStatuses(appService, bookHash));
  if (![...statuses.values()].some(hasDownload)) return [];
  let chapters: DownloadChapter[] = [];
  const currentDoc = live?.view?.book;
  if (currentDoc) {
    chapters = await chaptersFromDoc(currentDoc, currentDoc.toc ?? [], sectionLabel);
  } else if (book && !isAbsEbook(book)) {
    let file: ClosableFile | undefined;
    let doc: BookDoc | undefined;
    try {
      // URL-backed entries may outlive their file. Keep management local.
      if (book.url && !(await appService.getBookFileSize(book))) {
        return downloadedChapterRows(chapters, statuses, sectionLabel);
      }
      const { DocumentLoader } = await import('@/libs/document');
      file = (await appService.loadBookContent(book)).file as ClosableFile;
      doc = (await new DocumentLoader(file).open()).book;
      const nav = await appService.loadBookNav(book);
      chapters = await chaptersFromDoc(
        doc,
        isBookNavCacheCurrent(nav) ? nav.toc : (doc.toc ?? []),
        sectionLabel,
      );
    } catch (err) {
      console.warn('Unable to resolve offline audio chapter titles', err);
    } finally {
      try {
        await doc?.destroy?.();
      } catch (err) {
        console.warn('Unable to release offline audio book document', err);
      }
      await file?.close?.().catch((err) => {
        console.warn('Unable to close offline audio book file', err);
      });
    }
  }
  return downloadedChapterRows(chapters, statuses, sectionLabel);
};
