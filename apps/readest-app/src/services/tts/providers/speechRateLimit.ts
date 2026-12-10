import {
  type CustomTTSService,
  DEFAULT_OFFLINE_DOWNLOAD_CONCURRENCY,
  readOfflineDownloadConcurrency,
  readSynthesisLimit,
} from '@/types/customTTS';
import { type DownloadSynthesisOptions, SpeechSynthesisFatalError } from './types';

export const offlineConcurrency = (service: CustomTTSService): number =>
  readOfflineDownloadConcurrency(service.offlineDownloadConcurrency) ??
  DEFAULT_OFFLINE_DOWNLOAD_CONCURRENCY;

interface QueuedSpeech {
  service: CustomTTSService;
  download?: DownloadSynthesisOptions;
  signal: AbortSignal;
  start: () => void;
  reject: (reason: unknown) => void;
  detach: () => void;
}

// One queue per custom service configuration in this app window. Admission
// happens immediately before starting the network operation, including retries.
class SpeechQueue {
  #jobs: QueuedSpeech[] = [];
  #lastStart = -Infinity;
  #offlineInFlight = 0;
  #pauseUntil = 0;
  #rateLimitCount = 0;
  #lastLimit = -Infinity;
  #timer?: ReturnType<typeof setTimeout>;

  run<T>(
    service: CustomTTSService,
    signal: AbortSignal,
    download: DownloadSynthesisOptions | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const onAbort = () => {
        this.#jobs = this.#jobs.filter((entry) => entry !== job);
        job.detach();
        reject(signal.reason);
        this.#pump();
      };
      const onPromote = () => this.#pump();
      const job: QueuedSpeech = {
        service,
        signal,
        download,
        reject,
        detach: () => {
          signal.removeEventListener('abort', onAbort);
          download?.playbackPriority?.removeEventListener('abort', onPromote);
        },
        start: () => {
          const offline = download && !download.playbackPriority?.aborted;
          if (offline) this.#offlineInFlight++;
          void (async () => {
            try {
              resolve(await work());
            } catch (error) {
              reject(error);
              if (error instanceof SpeechSynthesisFatalError && !signal.aborted) {
                for (const pending of this.#jobs.splice(0)) {
                  pending.detach();
                  pending.reject(error);
                }
              }
            } finally {
              if (offline) this.#offlineInFlight--;
              this.#pump();
            }
          })();
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
      download?.playbackPriority?.addEventListener('abort', onPromote, { once: true });
      this.#jobs.push(job);
      this.#pump();
    });
  }

  pause(retryAfter?: string | null): void {
    const now = performance.now();
    this.#rateLimitCount = now - this.#lastLimit < 60_000 ? this.#rateLimitCount + 1 : 1;
    this.#lastLimit = now;
    const requestedDelay =
      retryAfter?.trim() &&
      (/^\d+(\.\d+)?$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now());
    const backoff = Math.min(30_000, 3_000 * 2 ** (this.#rateLimitCount - 1));
    const delay =
      typeof requestedDelay === 'number' && Number.isFinite(requestedDelay)
        ? Math.max(1_000, requestedDelay)
        : backoff;
    this.#pauseUntil = Math.max(this.#pauseUntil, now + delay);
    this.#pump();
  }

  #pump(): void {
    clearTimeout(this.#timer);
    while (this.#jobs.length) {
      let next = -1;
      let order = Infinity;
      for (const [index, job] of this.#jobs.entries()) {
        if (!job.download || job.download.playbackPriority?.aborted) {
          next = index;
          break;
        }
        if (job.download.order < order && this.#offlineInFlight < offlineConcurrency(job.service)) {
          next = index;
          order = job.download.order;
        }
      }
      if (next === -1) return;
      const job = this.#jobs[next]!;
      const rpm = readSynthesisLimit(job.service.requestsPerMinute);
      const now = performance.now();
      const startAt = Math.max(this.#pauseUntil, rpm ? this.#lastStart + 60_000 / rpm : 0);
      if (startAt > now) {
        if (this.#pauseUntil > now) {
          const until = Date.now() + Math.ceil(this.#pauseUntil - now);
          for (const waiting of this.#jobs) waiting.download?.onRateLimit?.(until);
        }
        this.#timer = setTimeout(
          () => this.#pump(),
          Math.min(2_147_483_647, Math.ceil(startAt - now)),
        );
        return;
      }
      this.#jobs.splice(next, 1);
      job.detach();
      if (job.signal.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      this.#lastStart = now;
      job.start();
    }
  }
}

const queues = new Map<string, SpeechQueue>();

const queueFor = (service: CustomTTSService): SpeechQueue => {
  let queue = queues.get(service.id);
  if (!queue) {
    queue = new SpeechQueue();
    queues.set(service.id, queue);
  }
  return queue;
};

export const runSpeechRequest = <T>(
  service: CustomTTSService,
  signal: AbortSignal,
  download: DownloadSynthesisOptions | undefined,
  work: () => Promise<T>,
): Promise<T> => queueFor(service).run(service, signal, download, work);

export const pauseSpeechRequests = (service: CustomTTSService, retryAfter?: string | null): void =>
  queueFor(service).pause(retryAfter);
