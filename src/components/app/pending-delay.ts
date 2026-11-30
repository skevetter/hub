/** Shorter waits finish before the reader could act on a cue, so they get none. */
export const PENDING_CUE_DELAY_MS = 300;

export function afterDelay(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}
