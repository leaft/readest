import { useEffect, useState } from 'react';
import { MdChevronLeft, MdChevronRight } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import TTSDownloadSpeed from '@/components/TTSDownloadSpeed';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { chapterSections } from '@/services/tts/downloadChapters';
import type { OfflineAudioChapter } from '@/services/tts/offlineAudioChapters';
import {
  clearBookTTSDownloads,
  listBookTTSDownloads,
} from '@/services/tts/providers/bookCacheStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';
import { formatBytes } from '@/utils/book';

const OPEN_EVENT = 'readest-show-offline-audio';

export const showOfflineAudioWindow = () => window.dispatchEvent(new Event(OPEN_EVENT));

interface DeleteTarget {
  bookHash: string;
  chapter?: OfflineAudioChapter;
}

export const OfflineAudioWindow = () => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const library = useLibraryStore((state) => state.library);
  const queued = useTTSDownloadStore((state) => state.items);
  const [isOpen, setIsOpen] = useState(false);
  const [downloads, setDownloads] = useState<Map<string, number>>();
  const [bookHash, setBookHash] = useState<string>();
  const [chapters, setChapters] = useState<OfflineAudioChapter[]>();
  const [selection, setSelection] = useState<DeleteTarget>();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const book = library.find((item) => item.hash === bookHash);
  const active = Object.values(queued).filter((item) => item.status === 'in_progress');
  const activeIds = active.map((item) => item.id).join(',');

  useEffect(() => {
    const open = () => setIsOpen(true);
    window.addEventListener(OPEN_EVENT, open);
    return () => window.removeEventListener(OPEN_EVENT, open);
  }, []);

  useEffect(() => {
    if (!isOpen || !appService) return;
    let closed = false;
    setError('');
    setDownloads(undefined);
    void listBookTTSDownloads(appService)
      .then((saved) => {
        if (!closed) setDownloads(saved);
      })
      .catch(() => {
        if (!closed) setError('Failed to read cache');
      });
    return () => {
      closed = true;
    };
  }, [activeIds, appService, isOpen]);

  useEffect(() => {
    if (!isOpen || !appService || !bookHash) return;
    let closed = false;
    setError('');
    setChapters(undefined);
    void import('@/services/tts/offlineAudioChapters')
      .then(({ loadOfflineAudioChapters }) =>
        loadOfflineAudioChapters(appService, bookHash, book, (index) =>
          _('Section {{index}}', { index }),
        ),
      )
      .then((rows) => {
        if (!closed) setChapters(rows);
      })
      .catch(() => {
        if (!closed) setError('Failed to read cache');
      });
    return () => {
      closed = true;
    };
    // The translation function is recreated during each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIds, appService, book, bookHash, isOpen]);

  const titleOf = (hash: string) => library.find((item) => item.hash === hash)?.title || hash;
  const rowsByBook = new Map(downloads);
  for (const item of active) {
    if (!rowsByBook.has(item.bookHash)) rowsByBook.set(item.bookHash, 0);
  }
  const rows = [...rowsByBook].sort(([a], [b]) => titleOf(a).localeCompare(titleOf(b)));
  const inBook = active.filter((item) => item.bookHash === bookHash);

  const deleteAudio = async () => {
    if (!appService || !selection || deleting) return;
    setDeleting(true);
    setError('');
    const { bookHash, chapter } = selection;
    const sections = chapter && chapterSections(chapter);
    try {
      const [{ ttsDownloadManager }, { ttsSessionManager }] = await Promise.all([
        import('@/services/tts/ttsDownloadManager'),
        import('@/services/tts/TTSSessionManager'),
      ]);
      if (!(sections && (await ttsDownloadManager.clearAttachedSections(bookHash, sections)))) {
        const attempted = sections ? [] : ttsDownloadManager.attemptedSections(bookHash);
        await ttsDownloadManager.removeBook(bookHash, sections);
        await ttsSessionManager.stopBook(bookHash);
        await clearBookTTSDownloads(appService, bookHash, sections);
        if (attempted.length) await clearBookTTSDownloads(appService, bookHash, attempted);
        useTTSDownloadStore.getState().forgetCompleted(bookHash, sections);
      }
      if (chapter) setChapters((saved) => saved?.filter((row) => row.key !== chapter.key));
      setSelection(undefined);
      setDownloads(await listBookTTSDownloads(appService));
    } catch (err) {
      console.warn('Failed to delete offline audio', err);
      setError('Failed to delete offline audio');
    } finally {
      setDeleting(false);
    }
  };

  const backToBooks = () => {
    setBookHash(undefined);
    setChapters(undefined);
    setError('');
  };

  return (
    <Dialog
      id='offline_audio_window'
      isOpen={isOpen}
      title={_('Offline Audio')}
      headerDetail={
        isOpen && bookHash && !selection ? <TTSDownloadSpeed bookHash={bookHash} /> : undefined
      }
      onClose={() => {
        if (deleting) return;
        setSelection(undefined);
        backToBooks();
        setIsOpen(false);
      }}
    >
      {isOpen && (
        <div className='flex flex-col gap-3 px-2 py-3'>
          {bookHash && !selection && (
            <div className='flex items-center gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-square btn-sm touch-target'
                aria-label={_('Go Back')}
                onClick={backToBooks}
              >
                <MdChevronLeft size={24} className='rtl:-scale-x-100' />
              </button>
              <h2 className='min-w-0 truncate font-semibold'>{titleOf(bookHash)}</h2>
            </div>
          )}
          {error && (
            <p role='alert' className='text-error text-sm'>
              {_(error)}
            </p>
          )}
          {!selection &&
            inBook
              .filter((item) => !chapters?.some((chapter) => chapter.key === item.chapterKey))
              .map((item) => (
                <p key={item.id} className='text-base-content/70 text-sm'>
                  {item.label} ·{' '}
                  {_('Downloading {{done}}/{{total}}', { done: item.done, total: item.total })}
                </p>
              ))}
          {selection ? (
            <>
              <p>
                {_('Delete offline audio for {{title}}?', {
                  title: selection.chapter?.label ?? titleOf(selection.bookHash),
                })}
              </p>
              <div className='flex justify-end gap-2'>
                <button
                  type='button'
                  className='btn'
                  disabled={deleting}
                  onClick={() => setSelection(undefined)}
                >
                  {_('Cancel')}
                </button>
                <button
                  type='button'
                  className='btn btn-error'
                  disabled={deleting}
                  onClick={() => void deleteAudio()}
                >
                  {deleting ? _('Loading…') : _('Delete')}
                </button>
              </div>
            </>
          ) : bookHash ? (
            !chapters ? (
              !error && <p role='status'>{_('Loading…')}</p>
            ) : chapters.length === 0 && !inBook.length ? (
              <p>{_('No offline audio downloads')}</p>
            ) : (
              <ul className='divide-base-300 divide-y'>
                {chapters.map((chapter) => (
                  <li key={chapter.key} className='flex items-center justify-between gap-3 py-2'>
                    <div className='min-w-0' style={{ paddingInlineStart: chapter.depth * 12 }}>
                      <p className='truncate font-medium'>{chapter.label}</p>
                      <p className='text-base-content/60 text-sm'>
                        {(() => {
                          const item = inBook.find((row) => row.chapterKey === chapter.key);
                          return item
                            ? _('Downloading {{done}}/{{total}}', {
                                done: item.done,
                                total: item.total,
                              })
                            : chapter.complete
                              ? _('Downloaded')
                              : _('Partly downloaded');
                        })()}
                      </p>
                    </div>
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm touch-target'
                      aria-label={_('Delete offline audio for {{title}}', { title: chapter.label })}
                      onClick={() => setSelection({ bookHash, chapter })}
                    >
                      {_('Delete')}
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : !downloads ? (
            !error && <p role='status'>{_('Loading…')}</p>
          ) : rows.length === 0 ? (
            <p>{_('No offline audio downloads')}</p>
          ) : (
            <ul className='divide-base-300 divide-y'>
              {rows.map(([hash, bytes]) => (
                <li key={hash} className='flex items-center justify-between gap-3 py-2'>
                  <button
                    type='button'
                    className='hover:bg-base-200 flex min-w-0 flex-1 items-center justify-between rounded-lg p-2 text-start'
                    aria-label={titleOf(hash)}
                    onClick={() => setBookHash(hash)}
                  >
                    <span className='min-w-0'>
                      <span className='block truncate font-medium'>{titleOf(hash)}</span>
                      {bytes > 0 && (
                        <span className='text-base-content/60 block text-sm'>
                          {formatBytes(bytes)}
                        </span>
                      )}
                      <TTSDownloadSpeed bookHash={hash} />
                    </span>
                    <MdChevronRight size={22} className='shrink-0 rtl:-scale-x-100' />
                  </button>
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm touch-target'
                    aria-label={_('Delete offline audio for {{title}}', { title: titleOf(hash) })}
                    onClick={() => setSelection({ bookHash: hash })}
                  >
                    {_('Delete')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Dialog>
  );
};
