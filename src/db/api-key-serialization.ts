import { AsyncLocalStorage } from "node:async_hooks";

interface Hold {
  apiKeyId: string;
  live: boolean;
}

const apiKeyQueues = new Map<string, Promise<void>>();
const heldKeys = new AsyncLocalStorage<readonly Hold[]>();

/**
 * Runs one operation at a time per key. Take it before opening the database transaction that
 * the operation uses: a transaction can hold the only connection, so queueing inside one waits
 * on an operation that is itself waiting for that connection. Nested calls for a key the caller
 * already holds run directly; work that outlives the hold queues like any other caller.
 */
export async function withApiKeySerialization<T>(
  apiKeyId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const held = heldKeys.getStore() ?? [];
  if (held.some((hold) => hold.apiKeyId === apiKeyId && hold.live)) return operation();
  const previous = apiKeyQueues.get(apiKeyId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  apiKeyQueues.set(apiKeyId, current);
  await previous;
  const hold: Hold = { apiKeyId, live: true };
  try {
    return await heldKeys.run([...held, hold], operation);
  } finally {
    hold.live = false;
    release();
    if (apiKeyQueues.get(apiKeyId) === current) apiKeyQueues.delete(apiKeyId);
  }
}
