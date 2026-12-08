import { useEffect, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { formatBytes } from '@/utils/book';
import {
  clearBookTTSDownloads,
  listBookTTSDownloads,
} from '@/services/tts/providers/bookCacheStore';

const OPEN_EVENT = 'readest-show-offline-audio';

export const showOfflineAudioWindow = () => window.dispatchEvent(new Event(OPEN_EVENT));

export const OfflineAudioWindow = () => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const library = useLibraryStore((state) => state.library);
  const [isOpen, setIsOpen] = useState(false);
  const [downloads, setDownloads] = useState<Map<string, number>>();
  const [selection, setSelection] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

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
  }, [appService, isOpen]);

  const titleOf = (hash: string) => library.find((book) => book.hash === hash)?.title || hash;
  const rows = [...(downloads ?? [])].sort(([a], [b]) => titleOf(a).localeCompare(titleOf(b)));

  const deleteAudio = async () => {
    if (!appService || !selection || deleting) return;
    setDeleting(true);
    setError('');
    try {
      const [{ ttsDownloadManager }, { ttsSessionManager }] = await Promise.all([
        import('@/services/tts/ttsDownloadManager'),
        import('@/services/tts/TTSSessionManager'),
      ]);
      await ttsDownloadManager.removeBook(selection);
      await ttsSessionManager.stopBook(selection);
      await clearBookTTSDownloads(appService, selection);
      setDownloads((saved) => new Map([...(saved ?? [])].filter(([hash]) => hash !== selection)));
      setSelection(undefined);
    } catch (err) {
      console.warn('Failed to delete offline audio', err);
      setError('Failed to delete offline audio');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog
      id='offline_audio_window'
      isOpen={isOpen}
      title={_('Offline Audio')}
      onClose={() => {
        if (deleting) return;
        setSelection(undefined);
        setIsOpen(false);
      }}
    >
      {isOpen && (
        <div className='flex flex-col gap-3 px-2 py-3'>
          {error && (
            <p role='alert' className='text-error text-sm'>
              {_(error)}
            </p>
          )}
          {selection ? (
            <>
              <p>{_('Delete offline audio for {{title}}?', { title: titleOf(selection) })}</p>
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
          ) : !downloads ? (
            !error && <p role='status'>{_('Loading…')}</p>
          ) : rows.length === 0 ? (
            <p>{_('No offline audio downloads')}</p>
          ) : (
            <ul className='divide-base-300 divide-y'>
              {rows.map(([hash, bytes]) => (
                <li key={hash} className='flex items-center justify-between gap-3 py-2'>
                  <div className='min-w-0'>
                    <p className='truncate font-medium'>{titleOf(hash)}</p>
                    {bytes > 0 && (
                      <p className='text-base-content/60 text-sm'>{formatBytes(bytes)}</p>
                    )}
                  </div>
                  <button
                    type='button'
                    className='btn btn-ghost btn-sm touch-target'
                    onClick={() => setSelection(hash)}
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
