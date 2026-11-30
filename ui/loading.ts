// Loading feedback helper. Feedback appears after a short delay (default
// 150 ms, always under 300 ms) so fast requests do not flicker, and is
// removed when the work settles. Pure and testable without a DOM.

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const LOADING_DELAY_MS = 150;

export async function withLoading<T>(
  work: () => Promise<T>,
  show: () => void,
  hide: () => void,
  scheduler: Scheduler,
  delayMs: number = LOADING_DELAY_MS
): Promise<T> {
  if (delayMs >= 300) throw new Error("Loading feedback must appear within 300 ms.");
  let shown = false;
  const handle = scheduler.setTimeout(() => {
    shown = true;
    show();
  }, delayMs);
  try {
    return await work();
  } finally {
    scheduler.clearTimeout(handle);
    if (shown) hide();
  }
}
