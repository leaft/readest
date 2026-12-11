// Sequential per-book download queue for the podcast-style chapter downloads.
// Mirrors transferManager's shape: a singleton that owns queue processing,
// per-item cancellation and localStorage persistence; the store is pure state.
//
// Custom speech downloads can prepare a second chapter. The shared speech
// scheduler admits batches in chapter priority order across both attempts.
//
// Processing is bound to the live TTS session: items are only started for a
// book whose controller is attached (the reader holds one per open book).
// Items for unattached books stay pending and resume the next time the book
// is opened — which is also what makes the persisted queue survive restarts.

import type { TTSDownloadItem } from '@/store/ttsDownloadStore';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';
import type { DownloadChapter, SectionCacheStatus } from './downloadChapters';
import { SpeechSynthesisFatalError, SpeechSynthesisPermanentError } from './providers/types';
import type { TTSController } from './TTSController';
import type { SectionDownloadProgress, TTSDownloader } from './TTSDownloader';

const QUEUE_KEY = 'readest_tts_download_queue';
const QUEUE_SCHEMA_VERSION = 1;
const MANUAL_RETRY_PRIORITY = 0;
// Each retry resumes from cached sentences.
const PARALLEL_CHAPTERS = 2;
const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];

interface PersistedQueueData {
  schemaVersion?: number;
  items: Record<string, TTSDownloadItem>;
}

interface ActiveDownload {
  id: string;
  bookHash: string;
  abortController: AbortController;
  controller: TTSController;
  sections: number[];
  pinReady: Promise<void>;
  settled: Promise<void>;
  resolveSettled: () => void;
  finalizing?: Promise<void>;
  cleanup?: Promise<void>;
}

export class TTSDownloadManager {
  #controllers = new Map<string, () => TTSController | null>();
  #activeDownloads = new Map<string, ActiveDownload>();
  #unsettledDownloads = new Map<string, Set<ActiveDownload>>();
  // Bumped by restartBook: a run that started reading statuses under an
  // older voice starts over instead of acting on them.
  #voiceGenerations = new Map<string, number>();
  // Items waiting out their retry delay.
  #retryWaits = new Map<string, ReturnType<typeof setTimeout>>();
  #isProcessing = false;
  #runningChapters = new Map<string, TTSDownloadItem>();
  #orders = new Map<string, number>();
  #nextOrder = 0;
  // Two chapters can fail before either attempt has released its slot.
  // Skipping one leaves the other pause in place; an explicit retry resets it.
  #blockedBooks = new Map<string, Set<string>>();
  #clearing = new Map<string, Map<number, number>>();
  #loaded = false;

  // Bind a book to the session that can download for it. `getController` is
  // re-read per item so a stale closure never outlives the session.
  attachController(bookHash: string, getController: () => TTSController | null): void {
    this.#controllers.set(bookHash, getController);
    this.#ensureLoaded();
    void this.processQueue();
  }

  detachController(bookHash: string): void {
    this.#controllers.delete(bookHash);
    this.restartBook(bookHash);
  }

  queueChapter(bookHash: string, chapter: DownloadChapter, priority: number = 10): void {
    this.#ensureLoaded();
    if (!this.#enqueueChapter(bookHash, chapter, priority, MANUAL_RETRY_PRIORITY)) return;
    this.#blockedBooks.delete(bookHash);
    this.persist();
    void this.processQueue();
  }

  #enqueueChapter(
    bookHash: string,
    chapter: DownloadChapter,
    priority: number,
    retryPriority?: number,
  ): boolean {
    const store = useTTSDownloadStore.getState();
    const existing = store.itemForChapter(bookHash, chapter.key);
    if (existing?.status === 'pending' || existing?.status === 'in_progress') return false;
    if (existing?.status === 'failed') {
      store.requeue(existing.id, retryPriority);
      return true;
    }
    store.enqueue(chapter, bookHash, priority);
    return true;
  }

  // The voice changed: audio is cached per voice, so a running download of
  // the book starts over with the new one. Cancelling the old run withdraws
  // what it still had pending (its jobs are cancelled).
  restartBook(bookHash: string): void {
    this.#ensureLoaded();
    this.#voiceGenerations.set(bookHash, (this.#voiceGenerations.get(bookHash) ?? 0) + 1);
    this.#blockedBooks.delete(bookHash);
    const store = useTTSDownloadStore.getState();
    store.forgetCompleted(bookHash);
    for (const active of [...this.#activeDownloads.values()]) {
      if (active.bookHash !== bookHash) continue;
      active.abortController.abort();
      this.#activeDownloads.delete(active.id);
      void this.#cancelActive(active);
      store.requeue(active.id);
    }
    this.persist();
    void this.processQueue();
  }

  queueAll(bookHash: string, chapters: DownloadChapter[]): void {
    this.#ensureLoaded();
    // 'Download all' batches run ahead of individually tapped chapters.
    let queued = false;
    for (const chapter of chapters) {
      queued = this.#enqueueChapter(bookHash, chapter, 1) || queued;
    }
    if (!queued) return;
    this.#blockedBooks.delete(bookHash);
    this.persist();
    void this.processQueue();
  }

  // Cancel an active download or drop a queued row. Aborting does not kill
  // the sentence currently being synthesized (the provider ignores signals);
  // the downloader unwinds at the next sentence boundary.
  cancelItem(id: string): void {
    this.#ensureLoaded();
    const active = this.#activeDownloads.get(id);
    active?.abortController.abort();
    // Removing the attempt before the row makes every late callback from that
    // attempt inert, even if the same deterministic row ID is queued again.
    this.#activeDownloads.delete(id);
    if (active) void this.#cancelActive(active);
    this.#removeQueuedItem(id);
    this.persist();
    void this.processQueue();
  }

  // Old caches dropped their download record on failure. The persisted queue
  // still has the section range needed to clear that partial audio.
  attemptedSections(bookHash: string): number[] {
    this.#ensureLoaded();
    const sections = new Set<number>();
    for (const item of useTTSDownloadStore.getState().itemsForBook(bookHash)) {
      if (item.status === 'pending' && !item.startedAt && !item.done && !item.retries) continue;
      for (let section = item.startSection; section < item.endSection; section++) {
        sections.add(section);
      }
    }
    return [...sections];
  }

  // Remove a book's queued downloads, or only the rows that overlap the
  // selected sections. Pause other attempts before the library edits the DB.
  async removeBook(bookHash: string, sections?: number[]): Promise<void> {
    this.#ensureLoaded();
    if (sections) this.detachController(bookHash);
    await this.#removeDownloads(bookHash, sections);
  }

  // The open reader already owns the cache connection. Cancel the selected
  // chapters and delete through that connection while other chapters continue.
  async clearAttachedSections(bookHash: string, sections: number[]): Promise<boolean> {
    const controller = this.#controllers.get(bookHash)?.();
    if (!controller) return false;
    const clearing = this.#clearing.get(bookHash) ?? new Map<number, number>();
    this.#clearing.set(bookHash, clearing);
    for (const section of sections) clearing.set(section, (clearing.get(section) ?? 0) + 1);
    try {
      await this.#removeDownloads(bookHash, sections, true);
      await controller.clearDownloads(sections);
      useTTSDownloadStore.getState().forgetCompleted(bookHash, sections);
      return true;
    } finally {
      for (const section of sections) {
        const count = clearing.get(section) ?? 0;
        if (count > 1) clearing.set(section, count - 1);
        else clearing.delete(section);
      }
      if (!clearing.size) this.#clearing.delete(bookHash);
      void this.processQueue();
    }
  }

  async #removeDownloads(
    bookHash: string,
    sections?: number[],
    keepOtherDownloads = false,
  ): Promise<void> {
    const store = useTTSDownloadStore.getState();
    const unsettledAttempts = [...(this.#unsettledDownloads.get(bookHash) ?? [])].filter(
      (attempt) =>
        !keepOtherDownloads || sections?.some((section) => attempt.sections.includes(section)),
    );
    for (const active of unsettledAttempts) {
      active.abortController.abort();
      if (this.#activeDownloads.get(active.id) === active) {
        this.#activeDownloads.delete(active.id);
      }
      void this.#cancelActive(active);
    }
    for (const item of store.itemsForBook(bookHash)) {
      if (sections && !sections.some((s) => s >= item.startSection && s < item.endSection)) {
        continue;
      }
      this.#removeQueuedItem(item.id);
    }
    this.persist();
    // Storage clearing and book deletion must wait for the ignored in-flight
    // synthesis signal to reach a sentence boundary. Otherwise that late
    // sentence can repopulate audio immediately after Clear all removed it.
    await Promise.all(unsettledAttempts.map((active) => active.settled));
  }

  private async processQueue(): Promise<void> {
    if (this.#isProcessing) return;
    this.#isProcessing = true;
    const parkedBooks = new Set<string>();
    try {
      for (;;) {
        const selection = this.#nextPendingItem(parkedBooks);
        if (!selection) break;
        const { item, controller, downloader } = selection;
        if (downloader.parallelChapters) {
          this.#runningChapters.set(item.id, item);
          void this.#execute(item, controller, downloader).finally(() => {
            this.#runningChapters.delete(item.id);
            void this.processQueue();
          });
        } else {
          const started = await this.#execute(item, controller, downloader);
          if (!started) parkedBooks.add(item.bookHash);
        }
      }
    } finally {
      this.#isProcessing = false;
    }
  }

  #nextPendingItem(parkedBooks: Set<string>) {
    const ordered = Object.values(useTTSDownloadStore.getState().items).sort(
      (a, b) => a.priority - b.priority || a.createdAt - b.createdAt,
    );
    const seen = new Set(parkedBooks);
    for (const item of ordered) {
      if (
        seen.has(item.bookHash) ||
        this.#blockedBooks.has(item.bookHash) ||
        this.#runningChapters.has(item.id)
      )
        continue;
      const controller = this.#controllers.get(item.bookHash)?.();
      const downloader = controller?.getTTSDownloader();
      if (!controller || !downloader) continue;
      if (!downloader.parallelChapters) {
        // Existing sequential engines keep the blocked chapter at the head.
        seen.add(item.bookHash);
      }
      if (!downloader.parallelChapters && this.#runningChapters.size) continue;
      if (downloader.parallelChapters && this.#runningChapters.size >= PARALLEL_CHAPTERS) continue;
      if (item.status === 'pending' && !this.#retryWaits.has(item.id)) {
        const clearing = this.#clearing.get(item.bookHash);
        if (
          clearing &&
          [...clearing.keys()].some(
            (section) => section >= item.startSection && section < item.endSection,
          )
        )
          continue;
        if (!this.#orders.has(item.id)) this.#orders.set(item.id, this.#nextOrder++);
        return { item, controller, downloader };
      }
    }
    return undefined;
  }

  async #execute(
    item: TTSDownloadItem,
    controller: TTSController,
    downloader: TTSDownloader,
  ): Promise<boolean> {
    const store = useTTSDownloadStore.getState();
    const current = store.items[item.id];
    if (!current || current.status !== 'pending') return true;
    let active: ActiveDownload | null = null;

    try {
      // Read section statuses fresh so restored rows and stale closures never
      // re-download a section that packed while the item sat in the queue.
      const generation = this.#voiceGenerations.get(item.bookHash) ?? 0;
      const range = Array.from(
        { length: item.endSection - item.startSection },
        (_, i) => item.startSection + i,
      );
      const statuses = await controller.getSectionCacheStatuses(range);
      // The voice changed meanwhile: these statuses (and this downloader)
      // are the old voice's. The item stays pending and runs again.
      if ((this.#voiceGenerations.get(item.bookHash) ?? 0) !== generation) return true;
      // Cancellation can land while SQLite is reading the statuses. The row
      // object is attempt identity until setInProgress replaces it; never
      // start synthesis for a row that disappeared or was requeued meanwhile.
      if (useTTSDownloadStore.getState().items[item.id] !== current) return true;
      const sections = range.filter((section) => {
        const status = statuses.get(section);
        return !status?.pinned || !status.packed;
      });
      if (sections.length === 0) {
        // Everything already packed while queued: nothing to download.
        if (useTTSDownloadStore.getState().items[item.id]?.status === 'pending') {
          store.completeItem(item.id, statuses);
          this.#orders.delete(item.id);
          this.persist();
        }
        return true;
      }

      // The pin starts before synthesis and belongs to this exact execution
      // attempt. Cancellation chains behind it so an immediate same-ID retry
      // cannot be unpinned by the old attempt's late teardown.
      let resolveSettled: () => void = () => {};
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      active = {
        id: item.id,
        bookHash: item.bookHash,
        abortController: new AbortController(),
        controller,
        sections,
        pinReady: controller.beginDownloadSections(sections),
        settled,
        resolveSettled,
      };
      const unsettled = this.#unsettledDownloads.get(item.bookHash) ?? new Set();
      unsettled.add(active);
      this.#unsettledDownloads.set(item.bookHash, unsettled);
      this.#activeDownloads.set(item.id, active);
      store.setInProgress(item.id);

      const isCurrent = () => this.#activeDownloads.get(item.id) === active;
      const finish = (result: string | ReadonlyMap<number, SectionCacheStatus>) => {
        if (!isCurrent()) return;
        this.#activeDownloads.delete(item.id);
        if (typeof result === 'string') this.#fail(item.id, result, true);
        else {
          store.completeItem(item.id, result);
          this.#orders.delete(item.id);
        }
        this.persist();
      };

      await active.pinReady;
      if (!isCurrent()) {
        await this.#cancelActive(active);
        return true;
      }

      const progressBySection = new Map<number, SectionDownloadProgress>();
      const onProgress = (progress: SectionDownloadProgress) => {
        if (!isCurrent()) return;
        progressBySection.set(progress.sectionIndex, progress);
        let done = 0;
        let total = 0;
        for (const section of progressBySection.values()) {
          done += section.done;
          total += section.total;
        }
        store.updateProgress(item.id, done, total);
      };

      const options = {
        order: this.#orders.get(item.id) ?? 0,
        onRateLimit: (until: number) => {
          if (isCurrent()) store.rateLimited(item.bookHash, until);
        },
        onStored: (characters: number, durationMs?: number) => {
          if (isCurrent()) store.addOutput(item.bookHash, characters, durationMs);
        },
      };
      await downloader.download(sections, onProgress, active.abortController.signal, options);

      if (!isCurrent()) {
        await this.#cancelActive(active);
        return true;
      }

      // A resolved synthesis attempt is not necessarily a successful download:
      // enumeration can be skipped, and offline/permanent misses resolve false.
      // The packed cache is the source of truth for whether the chapter is done.
      const finalStatuses = await controller.getSectionCacheStatuses(range);
      if (!isCurrent()) {
        await this.#cancelActive(active);
        return true;
      }
      const finalizing = new Set(sections);
      const incomplete = range.filter((section) => {
        const status = finalStatuses.get(section);
        return !status?.packed || (!status.pinned && !finalizing.has(section));
      });
      if (incomplete.length) {
        console.warn(
          `[TTS] download FAIL item=${item.id}` + ` incompleteSections=[${incomplete.join(',')}]`,
        );
        await this.#cancelActive(active);
        finish('Download incomplete');
      } else {
        active.finalizing = controller.completeDownloadSections(sections);
        await active.finalizing;
        if (!isCurrent()) {
          await this.#cancelActive(active);
          return true;
        }
        finish(finalStatuses);
      }
    } catch (err) {
      if (active) {
        await this.#cancelActive(active);
        if (this.#activeDownloads.get(item.id) !== active) return true;
        this.#activeDownloads.delete(item.id);
        if (downloader.parallelChapters && err instanceof SpeechSynthesisFatalError) {
          const blockers = this.#blockedBooks.get(item.bookHash) ?? new Set<string>();
          blockers.add(item.id);
          this.#blockedBooks.set(item.bookHash, blockers);
        }
        this.#failWith(item.id, err);
        this.persist();
      } else if (useTTSDownloadStore.getState().items[item.id] === current) {
        this.#failWith(item.id, err);
        this.persist();
      }
    } finally {
      if (active) {
        const unsettled = this.#unsettledDownloads.get(active.bookHash);
        unsettled?.delete(active);
        if (unsettled?.size === 0) this.#unsettledDownloads.delete(active.bookHash);
        active.resolveSettled();
      }
    }
    return true;
  }

  #failWith(id: string, err: unknown): void {
    const retryable =
      !(err instanceof SpeechSynthesisFatalError) &&
      !(err instanceof SpeechSynthesisPermanentError);
    this.#fail(id, err instanceof Error ? err.message : String(err), retryable);
  }

  #fail(id: string, error: string, retryable: boolean): void {
    const store = useTTSDownloadStore.getState();
    const retries = store.items[id]?.retries ?? 0;
    const delay = RETRY_DELAYS_MS[retries];
    if (!retryable || delay === undefined) {
      store.setFailed(id, error);
      return;
    }
    store.setRetrying(id);
    const wait = setTimeout(() => {
      this.#retryWaits.delete(id);
      void this.processQueue();
    }, delay);
    this.#retryWaits.set(id, wait);
  }

  #clearRetryWait(id: string): void {
    clearTimeout(this.#retryWaits.get(id));
    this.#retryWaits.delete(id);
  }

  #removeQueuedItem(id: string): void {
    const store = useTTSDownloadStore.getState();
    const item = store.items[id];
    if (item) {
      const blockers = this.#blockedBooks.get(item.bookHash);
      if (blockers?.delete(id) && !blockers.size) this.#blockedBooks.delete(item.bookHash);
    }
    this.#clearRetryWait(id);
    this.#orders.delete(id);
    store.removeItem(id);
  }

  #cancelActive(active: ActiveDownload): Promise<void> {
    if (!active.cleanup) {
      const release = () => active.controller.cancelDownloadSections(active.sections);
      // Completion and cancellation each consume exactly one active refcount.
      // Once finalization succeeds, a late cancel must not consume it again;
      // only a failed finalization falls back to the cancellation release.
      const cleanup = active.finalizing
        ? active.finalizing.then(
            () => undefined,
            () => release(),
          )
        : active.pinReady.then(
            () => release(),
            () => undefined,
          );
      active.cleanup = cleanup.catch((err) => {
        console.warn('Failed to release TTS download pins', err);
      });
    }
    return active.cleanup;
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      if (typeof localStorage === 'undefined') return;
      const stored = localStorage.getItem(QUEUE_KEY);
      if (!stored) return;
      const data = JSON.parse(stored) as PersistedQueueData;
      useTTSDownloadStore.getState().restoreItems(data.items ?? {});
    } catch (err) {
      console.error('Failed to load TTS download queue', err);
    }
  }

  private persist(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const data: PersistedQueueData = {
        schemaVersion: QUEUE_SCHEMA_VERSION,
        items: useTTSDownloadStore.getState().items,
      };
      localStorage.setItem(QUEUE_KEY, JSON.stringify(data));
    } catch (err) {
      console.error('Failed to persist TTS download queue', err);
    }
  }
}

export const ttsDownloadManager = new TTSDownloadManager();
