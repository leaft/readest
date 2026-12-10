import { useEffect, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';

export default function TTSDownloadSpeed({ bookHash }: { bookHash: string }) {
  const _ = useTranslation();
  const active = useTTSDownloadStore((state) =>
    Object.values(state.items).some(
      (item) => item.bookHash === bookHash && item.status === 'in_progress',
    ),
  );
  const output = useTTSDownloadStore((state) => state.outputByBook[bookHash]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (!active) return null;

  const remaining = Math.ceil(((output?.limitedUntil ?? 0) - now) / 1000);
  let characters = 0;
  let audioMs = 0;
  for (const sample of output?.samples ?? []) {
    if (sample.timestamp <= now - 60_000) continue;
    characters += sample.characters;
    audioMs += sample.audioMs;
  }
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const status =
    remaining > 0
      ? _('Rate limit · retry in {{seconds}} s', { seconds: remaining })
      : characters > 0
        ? _('Downloading · {{count}} characters/min', { count: format.format(characters) })
        : _('Synthesizing…');
  const playable =
    audioMs >= 60_000
      ? _('Last minute: {{minutes}} min of playable audio added', {
          minutes: format.format(audioMs / 60_000),
        })
      : audioMs > 0
        ? _('Last minute: {{seconds}} s of playable audio added', {
            seconds: format.format(audioMs / 1000),
          })
        : null;
  return (
    <div className='text-base-content/70 space-y-0.5 text-sm sm:text-xs'>
      <p>{status}</p>
      {playable && <p>{playable}</p>}
    </div>
  );
}
