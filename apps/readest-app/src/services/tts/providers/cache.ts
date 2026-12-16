// Persistent-cache decorator for any SpeechProvider. Content-addressed:
// key = hash(version, provider id, lang, voice, pitch, text) — the playback
// RATE is excluded by construction because providers never see it, which is
// what makes cached audio replayable at any speed.
//
// The store is pluggable (see the design doc: per-book SQLite database with
// section packs). Every store failure degrades to plain synthesis — the
// cache must never be able to break playback.

import { md5 } from 'js-md5';
import type { TTSWordBoundary } from '@/libs/edgeTTS';
import type { SectionCacheStatus } from '../downloadChapters';
import type { TTSVoice } from '../types';
import type {
  DownloadSynthesisOptions,
  PrefetchOptions,
  SpeechProvider,
  SpeechDownloadSentence,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
  TTSLane,
} from './types';

export interface TTSCacheEntry {
  audio: ArrayBuffer;
  boundaries: TTSWordBoundary[];
  durationMs?: number;
  batchKeys?: string[];
}

export const SPEECH_BATCH_KEY_PREFIX = 'batch:';

export interface CachedSpeechBatch {
  key: string;
  marks: { ordinal: number; label: string }[];
  sourceKeys: string[];
}

export interface TTSCacheStore {
  // Open the backing store ahead of the first lookup (no-op if it cannot yet).
  open?(): Promise<void>;
  get(key: string): Promise<TTSCacheEntry | null>;
  // Which of these keys are cached, in one lookup (a download checks a whole
  // section at once).
  cachedKeys?(keys: string[]): Promise<Set<string>>;
  getSectionBatches?(section: number): Promise<CachedSpeechBatch[]>;
  // Called with the keys a synced pack brought, once it is imported.
  onImported?(listener: (keys: string[]) => void): void;
  put(
    key: string,
    entry: TTSCacheEntry,
    meta?: { provider?: string; voice?: string },
  ): Promise<void>;
  // Section manifest hooks (see the pack-compaction design): ordered mark
  // labels per section, and the observed synthesis key per sentence ordinal.
  registerSectionMarks?(
    section: number,
    marks: string[],
    preserveDownload?: boolean,
  ): Promise<void>;
  recordMarkKey?(
    section: number,
    ordinal: number,
    key: string,
    preserveBatch?: boolean,
  ): Promise<void>;
  // recordMarkKey for many ordinals of a section at once.
  recordMarkKeys?(section: number, marks: { ordinal: number; key: string }[]): Promise<void>;
  beginDownloadSections?(sections: number[]): Promise<void>;
  completeDownloadSections?(sections: number[]): Promise<void>;
  cancelDownloadSections?(sections: number[]): Promise<void>;
  clearDownloads?(sections?: number[]): Promise<void>;
  hasDownloads?(): Promise<boolean>;
  // Force completed sections to compact into packs now (and push if sync is
  // on), rather than waiting for the debounced timer. Used by downloads.
  // Returns the pack count (SqliteTTSCacheStore) or void (BookTTSCacheStore).
  compact?(): Promise<number | void>;
  // Per-section download status + total size, for the podcast UI.
  getSectionStatuses?(): Promise<Map<number, SectionCacheStatus>>;
  // Per-ordinal audio durations (seconds) of a section's cached sentences for
  // one voice, boundary-derived without reading audio. Feeds the timeline's
  // duration hydration so downloaded chapters report a measured timeline.
  getSectionDurations?(section: number, voice: string): Promise<Map<number, number>>;
  totalCacheBytes?(): Promise<number>;
  // Flush and release backing resources (the per-book database handle).
  close?(): Promise<void>;
}

// Whitespace is not spoken, and playback (the rendered view) and chapter
// downloads (a fresh copy of the section) do not always agree on it: keyed
// as-is, one sentence cached, packed and synced twice. Text without such
// whitespace keeps its key.
export const computeTTSCacheKey = (providerId: string, req: SpeechSynthesisRequest): string =>
  md5(
    JSON.stringify([
      'tts-v1',
      providerId,
      req.lang,
      req.voice,
      req.pitch,
      req.text.replace(/\s+/g, ' ').trim(),
    ]),
  );

// Recently read or synthesized sentences kept in memory: a store read costs
// hundreds of ms on device, and audio fetched ahead plays from here at the
// paragraph boundary. A few minutes of speech is a few MB.
const RECENT_BYTES = 16 * 1024 * 1024;

export class CachingProvider implements SpeechProvider {
  readonly #inner: SpeechProvider;
  readonly #store: TTSCacheStore;
  // Dedups whole get-or-synthesize flows: the playback scheduler and the
  // preloader routinely race the same sentence.
  readonly #playbackPriorities = new Map<string, AbortController>();
  readonly #downloadWrites = new Map<string, Promise<boolean>>();
  readonly #inflight = new Map<string, Promise<SpeechSynthesisResult>>();
  readonly #recent = new Map<string, SpeechSynthesisResult>();
  // The request behind each in-flight key, for #onImported.
  readonly #inflightReqs = new Map<string, SpeechSynthesisRequest>();
  #recentBytes = 0;
  // Present only for a windowed inner provider: callers feature-detect it to
  // choose windowed prefetch over synthesizing preloads.
  readonly prefetch?: SpeechProvider['prefetch'];
  readonly groupVoices?: SpeechProvider['groupVoices'];
  readonly compareVoices?: SpeechProvider['compareVoices'];

  constructor(inner: SpeechProvider, store: TTSCacheStore) {
    this.#inner = inner;
    this.#store = store;
    if (inner.prefetch) this.prefetch = this.#prefetch.bind(this);
    if (inner.groupVoices) this.groupVoices = inner.groupVoices.bind(inner);
    if (inner.compareVoices) this.compareVoices = inner.compareVoices.bind(inner);
    store.onImported?.((keys) => this.#onImported(keys));
  }

  get id(): string {
    return this.#inner.id;
  }

  #key(req: SpeechSynthesisRequest): string {
    const scope = this.#inner.cacheScope?.(req);
    return computeTTSCacheKey(scope ? `${this.#inner.id}#${scope}` : this.#inner.id, req);
  }

  #keys(req: SpeechSynthesisRequest): string[] {
    const keys = [this.#key(req)];
    for (const scope of this.#inner.legacyCacheScopes?.(req) ?? []) {
      keys.push(computeTTSCacheKey(`${this.#inner.id}#${scope}`, req));
    }
    return [...new Set(keys)];
  }

  get label(): string {
    return this.#inner.label;
  }

  get fallbackVoiceId(): string | undefined {
    return this.#inner.fallbackVoiceId;
  }

  get sameLanguageVoicesOnly(): boolean | undefined {
    return this.#inner.sameLanguageVoicesOnly;
  }

  init(): Promise<boolean> {
    // Opening the per-book database takes about a second on device: overlap it
    // with engine init instead of the first sentence's lookup.
    void this.#store.open?.().catch(() => {});
    return this.#inner.init();
  }

  #remember(key: string, result: SpeechSynthesisResult) {
    const old = this.#recent.get(key);
    if (old) this.#recentBytes -= old.audio.byteLength;
    this.#recent.delete(key);
    this.#recent.set(key, { ...result, audio: result.audio.slice(0) });
    this.#recentBytes += result.audio.byteLength;
    for (const [oldest, entry] of this.#recent) {
      if (this.#recentBytes <= RECENT_BYTES) break;
      this.#recent.delete(oldest);
      this.#recentBytes -= entry.audio.byteLength;
    }
  }

  getAllVoices(): Promise<TTSVoice[]> {
    return this.#inner.getAllVoices();
  }

  pickDefaultVoice(voices: TTSVoice[]): string | undefined {
    return this.#inner.pickDefaultVoice?.(voices);
  }

  #prefetch(
    reqs: SpeechSynthesisRequest[],
    lane: TTSLane,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): void {
    if (this.#inner.cacheable === false) {
      this.#inner.prefetch?.(reqs, lane, signal, options);
      return;
    }
    void this.#prefetchUncached(reqs, lane, signal, options);
  }

  async #prefetchUncached(
    reqs: SpeechSynthesisRequest[],
    lane: TTSLane,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): Promise<void> {
    const uncached: SpeechSynthesisRequest[] = [];
    const toFill: SpeechSynthesisRequest[] = [];
    // A caller that needs no cached audio back (a download) checks the whole
    // batch in one lookup instead of reading each sentence.
    const cachedKeys =
      this.#store.cachedKeys && !options?.onDelivered
        ? await this.#store
            .cachedKeys(reqs.flatMap((req) => this.#keys(req)))
            .catch(() => new Set<string>()) // Unreadable store: treat as uncached.
        : null;
    for (const req of reqs) {
      const key = this.#key(req);
      // Already being filled: still forwarded, so the provider can raise a
      // preload's priority once its paragraph starts.
      if (this.#inflight.has(key)) {
        uncached.push(req);
        continue;
      }
      if (cachedKeys) {
        if (this.#recent.has(key) || this.#keys(req).some((candidate) => cachedKeys.has(candidate)))
          continue;
      } else {
        try {
          const cached = this.#recent.get(key) ?? (await this.#readStored(req));
          if (cached) {
            this.#remember(key, cached);
            options?.onDelivered?.(req, { audio: cached.audio, boundaries: cached.boundaries });
            continue;
          }
        } catch {
          // Unreadable store: treat as uncached.
        }
      }
      uncached.push(req);
      toFill.push(req);
    }
    if (signal.aborted || uncached.length === 0) return;
    this.#inner.prefetch?.(uncached, lane, signal, options);
    // Persist every sentence as it arrives, even one playback never asks for
    // (stop, seek): it was synthesized and paid for, so keep it.
    for (const req of toFill) {
      this.synthesize(req, signal, options).catch(() => {});
    }
  }

  async synthesize(
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): Promise<SpeechSynthesisResult> {
    if (this.#inner.cacheable === false) {
      return this.#inner.synthesize(req, signal, options);
    }
    const key = this.#key(req);
    const pending = this.#inflight.get(key);
    if (pending) {
      if (!options?.download && !options?.background) this.#playbackPriorities.get(key)?.abort();
      const result = await pending;
      if (options?.download) await this.#ensureDownload(key, req, result, signal, options.download);
      // Joiners get their own buffer: decodeAudioData detaches its input.
      return { ...result, audio: result.audio.slice(0) };
    }
    if (options?.download) {
      const promotion = new AbortController();
      this.#playbackPriorities.set(key, promotion);
      options = {
        ...options,
        download: { ...options.download, playbackPriority: promotion.signal },
      };
    }
    const promise = this.#getOrSynthesize(key, req, signal, options);
    this.#inflight.set(key, promise);
    this.#inflightReqs.set(key, req);
    try {
      const result = await promise;
      if (options?.download) await this.#ensureDownload(key, req, result, signal, options.download);
      return result;
    } finally {
      // Always cleared — a failed slot must not poison the retry path.
      this.#inflight.delete(key);
      this.#inflightReqs.delete(key);
      this.#playbackPriorities.delete(key);
    }
  }

  async #getOrSynthesize(
    key: string,
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): Promise<SpeechSynthesisResult> {
    const recent = this.#recent.get(key);
    if (recent) return this.#served(req, recent);
    try {
      const cached = await this.#readStored(req);
      if (cached) {
        this.#remember(key, cached);
        return this.#served(req, cached);
      }
    } catch (err) {
      console.warn('TTS cache read failed; synthesizing instead', err);
    }
    const result = await this.#inner.synthesize(req, signal, options);
    if (options?.download) signal.throwIfAborted();
    this.#remember(key, result);
    if (options?.download) return result;
    try {
      await this.#store.put(key, result, { provider: this.#inner.id, voice: req.voice });
    } catch (err) {
      console.warn('TTS cache write failed; continuing uncached', err);
    }
    return result;
  }

  // Playback can use memory-only audio. A download must repair the missing
  // disk entry even when it joins playback or reuses audio from a failed write.
  async #ensureDownload(
    key: string,
    req: SpeechSynthesisRequest,
    result: SpeechSynthesisResult,
    signal: AbortSignal,
    options: DownloadSynthesisOptions,
  ): Promise<void> {
    signal.throwIfAborted();
    const legacyKeys = this.#keys(req).filter((candidate) => candidate !== key);
    if (legacyKeys.length && (await this.#store.cachedKeys?.(legacyKeys))?.size) return;
    const { available, fresh } = await this.#storeDownload(key, req, result, signal);
    signal.throwIfAborted();
    if (!available) throw new Error('Could not write offline audio to the cache');
    if (fresh) options.onStored?.(Array.from(req.text).length, result.durationMs);
  }

  async #storeDownload(
    key: string,
    req: SpeechSynthesisRequest,
    result: SpeechSynthesisResult,
    signal: AbortSignal,
  ): Promise<{ available: boolean; fresh: boolean }> {
    const pending = this.#downloadWrites.get(key);
    if (pending) return { available: await pending, fresh: false };
    let fresh = false;
    const write = (async () => {
      if (this.#store.cachedKeys && (await this.#store.cachedKeys([key])).has(key)) return true;
      if (signal.aborted) return false;
      await this.#store.put(key, result, { provider: this.#inner.id, voice: req.voice });
      fresh = !this.#store.cachedKeys || (await this.#store.cachedKeys([key])).has(key);
      return fresh;
    })();
    this.#downloadWrites.set(key, write);
    try {
      const available = await write;
      return { available, fresh };
    } finally {
      this.#downloadWrites.delete(key);
    }
  }

  async #readStored(req: SpeechSynthesisRequest): Promise<TTSCacheEntry | null> {
    for (const key of this.#keys(req)) {
      const cached = await this.#store.get(key);
      if (cached) return cached;
    }
    return null;
  }

  async preloadCached(req: SpeechSynthesisRequest, signal: AbortSignal) {
    if (this.#inner.cacheable === false || signal.aborted) return null;
    const key = this.#key(req);
    const recent = this.#recent.get(key);
    if (recent) return recent;
    const cached = await this.#readStored(req).catch(() => null);
    if (!cached || signal.aborted) return null;
    this.#remember(key, cached);
    return cached;
  }

  // A synced pack arrived after these sentences' own lookups missed: the
  // provider need not synthesize the ones still in flight.
  #onImported(keys: string[]): void {
    for (const key of keys) {
      const req = this.#inflightReqs.get(key);
      if (!req) continue;
      void this.#store
        .get(key)
        .then((cached) => {
          if (cached) this.#served(req, cached);
        })
        .catch(() => {});
    }
  }

  // A sentence served from the cache may still be pending in the provider
  // (prefetched before a synced pack brought it): it need not synthesize it.
  #served(req: SpeechSynthesisRequest, cached: SpeechSynthesisResult): SpeechSynthesisResult {
    this.#inner.fulfill?.(req, { audio: cached.audio.slice(0), boundaries: cached.boundaries });
    return { ...cached, audio: cached.audio.slice(0) };
  }

  get canBatchDownloads(): boolean {
    return (
      this.#inner.canBatchDownloads !== false &&
      this.#inner.synthesizeDownloadBatches !== undefined &&
      this.#inner.cacheable !== false
    );
  }

  async getSectionBatches(section: number): Promise<CachedSpeechBatch[]> {
    try {
      return (await this.#store.getSectionBatches?.(section)) ?? [];
    } catch {
      return [];
    }
  }

  matchesBatchMark(batch: CachedSpeechBatch, index: number, req: SpeechSynthesisRequest): boolean {
    return batch.sourceKeys[index] === this.#key(req);
  }

  async readBatch(key: string): Promise<TTSCacheEntry | null> {
    // Read the durable copy, so clearing a download can't replay a stale in-memory clip.
    return this.#store.get(key).catch(() => null);
  }

  async warmDownloadBatches(
    section: number,
    sentences: SpeechDownloadSentence[],
    signal: AbortSignal,
    onCached: (ordinal: number) => void,
    download?: DownloadSynthesisOptions,
  ): Promise<void> {
    if (!this.canBatchDownloads) return;
    const requests = new Map(sentences.map(({ ordinal, req }) => [ordinal, req]));
    const identify = (ordinals: number[]) => {
      const reqs = ordinals.map((ordinal) => requests.get(ordinal)!);
      const batchKeys = reqs.map((req) => this.#key(req));
      const key = `${SPEECH_BATCH_KEY_PREFIX}${md5(JSON.stringify([ordinals[0], batchKeys]))}`;
      return { key, reqs, batchKeys };
    };
    for await (const { ordinals, result } of this.#inner.synthesizeDownloadBatches!(
      sentences,
      signal,
      download,
      (ordinals) => {
        const { key } = identify(ordinals);
        const recent = this.#recent.get(key);
        return recent ? Promise.resolve(recent) : this.readBatch(key);
      },
    )) {
      if (signal.aborted) return;
      const { key, reqs, batchKeys } = identify(ordinals);
      const entry = { ...result, batchKeys };
      this.#remember(key, entry);
      await this.#store.recordMarkKeys?.(
        section,
        ordinals.map((ordinal) => ({ ordinal, key })),
      );
      const { available, fresh } = await this.#storeDownload(key, reqs[0]!, entry, signal);
      if (signal.aborted) return;
      if (!available) throw new Error('Could not save offline audio batch');
      for (const ordinal of ordinals) onCached(ordinal);
      if (fresh) {
        const characters = reqs.reduce((count, req) => count + Array.from(req.text).length, 0);
        download?.onStored?.(characters, result.durationMs);
      }
    }
  }

  // Check durable audio and map the section's marks before the workers start.
  // Mapping misses as well as hits protects new writes from eviction as soon
  // as they land, even when another sentence is written at the cache limit.
  async cachedSentences(
    section: number,
    sentences: { ordinal: number; req: SpeechSynthesisRequest }[],
    record = true,
  ): Promise<Set<number>> {
    if (this.#inner.cacheable === false || !this.#store.cachedKeys) {
      return new Set();
    }
    const keyed = sentences.map(({ ordinal, req }) => ({ ordinal, keys: this.#keys(req) }));
    try {
      const batches = await this.getSectionBatches(section);
      const byOrdinal = new Map(keyed.map(({ ordinal, keys }) => [ordinal, keys]));
      for (const batch of batches) {
        if (
          batch.marks.every(({ ordinal }, index) =>
            byOrdinal.get(ordinal)?.includes(batch.sourceKeys[index]!),
          )
        ) {
          for (const { ordinal } of batch.marks) byOrdinal.get(ordinal)!.unshift(batch.key);
        }
      }
      const stored = await this.#store.cachedKeys(keyed.flatMap(({ keys }) => keys));
      const marks = keyed.map(({ ordinal, keys }) => ({
        ordinal,
        key: keys.find((candidate) => stored.has(candidate)) ?? keys[0]!,
      }));
      if (record && marks.length) await this.#store.recordMarkKeys?.(section, marks);
      return new Set(marks.filter(({ key }) => stored.has(key)).map(({ ordinal }) => ordinal));
    } catch {
      // Unreadable store: synthesize as if nothing were cached.
      return new Set();
    }
  }

  // Ordered sentence labels for a section, from the timeline enumeration.
  async registerSectionManifest(
    section: number,
    marks: string[],
    preserveDownload?: boolean,
  ): Promise<void> {
    await this.#store
      .registerSectionMarks?.(section, marks, ...(preserveDownload ? [true] : []))
      .catch((err) => {
        console.warn('TTS cache manifest registration failed', err);
      });
  }

  // The sentence at this ordinal audibly played from this synthesis request;
  // record its cache key so the section can compact once fully covered.
  async recordMark(
    section: number,
    ordinal: number,
    req: SpeechSynthesisRequest,
    preserveBatch?: boolean,
  ): Promise<void> {
    if (this.#inner.cacheable === false) return;
    try {
      const keys = this.#keys(req);
      const stored = keys.length > 1 ? await this.#store.cachedKeys?.(keys) : undefined;
      const key = keys.find((candidate) => stored?.has(candidate)) ?? keys[0]!;
      await this.#store.recordMarkKey?.(section, ordinal, key, ...(preserveBatch ? [true] : []));
    } catch (err) {
      console.warn('TTS cache mark recording failed', err);
    }
  }

  async beginDownloadSections(sections: number[]): Promise<void> {
    await this.#store.beginDownloadSections?.(sections);
  }

  async completeDownloadSections(sections: number[]): Promise<void> {
    await this.#store.completeDownloadSections?.(sections);
  }

  async cancelDownloadSections(sections: number[]): Promise<void> {
    await this.#store.cancelDownloadSections?.(sections);
  }

  async clearDownloads(sections?: number[]): Promise<void> {
    await this.#store.clearDownloads?.(sections);
    // Drop the memory cache too so an explicit clear removes the old audio.
    this.#recent.clear();
    this.#recentBytes = 0;
  }

  async compact(): Promise<void> {
    await this.#store.compact?.();
  }

  async getSectionStatuses(): Promise<Map<number, SectionCacheStatus>> {
    return (await this.#store.getSectionStatuses?.()) ?? new Map();
  }

  async getSectionDurations(section: number, voice: string): Promise<Map<number, number>> {
    try {
      return (await this.#store.getSectionDurations?.(section, voice)) ?? new Map();
    } catch (err) {
      console.warn('TTS cache duration read failed', err);
      return new Map();
    }
  }

  async totalCacheBytes(): Promise<number> {
    return (await this.#store.totalCacheBytes?.()) ?? 0;
  }

  async shutdown(): Promise<void> {
    await this.#inner.shutdown?.();
    try {
      await this.#store.close?.();
    } catch (err) {
      console.warn('TTS cache close failed', err);
    }
  }
}
