import type { Result } from "../contract/respond.js";

/**
 * A request that never reaches the server (offline, dropped connection) rejects instead of
 * returning an error result. A loader that lets it escape replaces the whole page with the
 * route error screen. Returning null leaves the panel to read again and show its own retry.
 */
export async function readForLoader<T>(read: () => Promise<Result<T>>): Promise<Result<T> | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}
