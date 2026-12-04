export type Bounded<T> =
  | { status: "done"; value: T }
  | { status: "timeout" }
  | { status: "aborted" };

/**
 * Waits for `work` for at most `timeoutMs` and until `signal` aborts. It cannot cancel the work:
 * a timeout or abort only stops the caller from waiting, and a late result or failure is dropped.
 */
export function awaitBounded<T>(
  work: Promise<T>,
  options: { timeoutMs: number; signal: AbortSignal },
): Promise<Bounded<T>> {
  const { timeoutMs, signal } = options;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.resolve({ status: "aborted" });
  }
  return new Promise<Bounded<T>>((resolve, reject) => {
    const cleanups: (() => void)[] = [];
    const settle = (finish: () => void): void => {
      for (const cleanup of cleanups) cleanup();
      finish();
    };
    const timer = setTimeout(() => settle(() => resolve({ status: "timeout" })), timeoutMs);
    timer.unref();
    cleanups.push(() => clearTimeout(timer));
    const onAbort = () => settle(() => resolve({ status: "aborted" }));
    signal.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener("abort", onAbort));
    work.then(
      (value) => settle(() => resolve({ status: "done", value })),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}
