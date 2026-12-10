/**
 * A user-configured speech service, including OpenAI-compatible HTTP and Realtime.
 * Its voices join the Read Aloud voice picker as one group; synced as the
 * `custom_tts` replica kind with `apiKey` encrypted.
 */
export interface CustomTTSService {
  id: string;
  name: string;
  /** e.g. https://api.openai.com/v1 */
  baseUrl: string;
  apiKey?: string;
  model: string;
  requestsPerMinute?: number;
  maxSynthesisCharacters?: number;
  offlineDownloadConcurrency?: number;
  /** Style instructions for models that take them (e.g. gpt-4o-mini-tts). */
  instructions?: string;
  /** HTTP speech format to request; unset means MP3. 'none' sends no format, for
   * services that only produce their own default (often WAV). */
  responseFormat?: 'mp3' | 'wav' | 'none';
  /** Comma-separated voice names, used instead of asking the service, for
   * services that can't list their voices (e.g. Gemini behind a gateway). */
  voices?: string;
  disabled?: boolean;
  addedAt: number;
  updatedAt: number;
  deletedAt?: number;
  reincarnation?: string;
  lastSeenCipher?: Record<string, string>;
}

export const readSynthesisLimit = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export const DEFAULT_OFFLINE_DOWNLOAD_CONCURRENCY = 3;
export const MAX_OFFLINE_DOWNLOAD_CONCURRENCY = 50;

export const readOfflineDownloadConcurrency = (value: unknown): number | undefined => {
  const limit = readSynthesisLimit(value);
  return limit !== undefined && limit <= MAX_OFFLINE_DOWNLOAD_CONCURRENCY ? limit : undefined;
};
