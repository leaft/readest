import { type CustomTTSService, readSynthesisLimit } from '@/types/customTTS';

// Separate reader sessions in this window share the budget for this service.
const lastRequest = new Map<string, number>();

const wait = (delay: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal.addEventListener('abort', onAbort, { once: true });
  });

const waitForRate = async (id: string, rpm: number, signal: AbortSignal): Promise<void> => {
  const interval = 60_000 / rpm;
  for (;;) {
    signal.throwIfAborted();
    const now = performance.now();
    const previous = lastRequest.get(id);
    const delay = previous === undefined ? 0 : previous + interval - now;
    if (delay <= 0) {
      lastRequest.set(id, now);
      return;
    }
    // Other queued callers can wake at the same time. Recheck after waiting
    // so only the first to acquire this slot sends a request.
    await wait(Math.ceil(delay), signal);
  }
};

export const waitForSpeechSlot = (
  service: CustomTTSService,
  signal: AbortSignal,
): Promise<void> | undefined => {
  const rpm = readSynthesisLimit(service.requestsPerMinute);
  return rpm ? waitForRate(service.id, rpm, signal) : undefined;
};
