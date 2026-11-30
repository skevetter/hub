import {
  SimpleContextFetchingStrategy,
  SimpleShardingStrategy,
  WebSocketShard,
  WebSocketShardEvents,
  managerToFetchingStrategyOptions,
  type IIdentifyThrottler,
  type IShardingStrategy,
  type WebSocketManager,
  type WebSocketShardDestroyOptions,
  type WebSocketShardEventsMap,
} from "@discordjs/ws";
import { WebSocket } from "ws";

const IDENTIFY_INTERVAL_MS = 5_000;
const IDENTIFY_JITTER_MS = 1_500;
const IDENTIFY_SLOT_MS = IDENTIFY_INTERVAL_MS + IDENTIFY_JITTER_MS;

export function createDiscordGatewayStrategy(
  manager: WebSocketManager,
  startup: AbortSignal,
  allowIdentifyDelay: (extraMs: number) => void,
): IShardingStrategy {
  const shards = new Map<number, StartupShard>();
  // Use the SDK's Collection without changing Hub's dependency resolution.
  const statusFactory = new SimpleShardingStrategy(manager);

  startup.addEventListener(
    "abort",
    () => {
      const reason: unknown = startup.reason;
      const error =
        reason instanceof Error ? reason : new Error("Discord gateway startup cancelled");
      for (const shard of shards.values()) shard.abort(error);
    },
    { once: true },
  );

  return {
    async spawn(ids) {
      startup.throwIfAborted();
      const options = await managerToFetchingStrategyOptions(manager);
      startup.throwIfAborted();
      const concurrency = options.gatewayInformation.session_start_limit.max_concurrency;
      allowIdentifyDelay(identifyAllowance(ids, concurrency));
      const context = new StartupShardContext(manager, options, startup);
      for (const id of ids) {
        const shard = new StartupShard(context, id, startup);
        for (const event of Object.values(WebSocketShardEvents)) {
          shard.on(event, (payload: WebSocketShardEventsMap[typeof event][0]) => {
            if (!startup.aborted) manager.emit(event, { ...payload, shardId: id });
          });
        }
        shards.set(id, shard);
      }
    },
    async connect() {
      startup.throwIfAborted();
      await Promise.all(Array.from(shards.values(), (shard) => shard.connect()));
    },
    async destroy(options) {
      await Promise.all(Array.from(shards.values(), (shard) => shard.destroy(options)));
      shards.clear();
    },
    async fetchStatus() {
      const statuses = await statusFactory.fetchStatus();
      for (const [id, shard] of shards) statuses.set(id, shard.status);
      return statuses;
    },
    async send(id, payload) {
      const shard = shards.get(id);
      if (shard === undefined) throw new RangeError(`Shard ${id} not found`);
      await shard.send(payload);
    },
  };
}

const MAX_IDENTIFY_ALLOWANCE_MS = 600_000;

// A malformed Gateway answer must not weaken identify pacing or the startup budget.
function bucketCount(value: number): number {
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function identifyAllowance(ids: number[], maxConcurrency: number): number {
  const concurrency = bucketCount(maxConcurrency);
  const buckets = new Map<number, number>();
  let longest = 1;
  for (const id of ids) {
    const bucket = id % concurrency;
    const count = (buckets.get(bucket) ?? 0) + 1;
    buckets.set(bucket, count);
    longest = Math.max(longest, count);
  }
  return Math.min((longest - 1) * IDENTIFY_SLOT_MS, MAX_IDENTIFY_ALLOWANCE_MS);
}

export interface GatewayInformationSource {
  fetchGatewayInformation(): Promise<{ session_start_limit: { max_concurrency: number } }>;
}

export function createDiscordIdentifyThrottler(startup: AbortSignal) {
  const throttlers = new WeakMap<GatewayInformationSource, Promise<IIdentifyThrottler>>();
  return (manager: GatewayInformationSource) => {
    const cached = throttlers.get(manager);
    if (cached !== undefined) return cached;
    const throttler = manager
      .fetchGatewayInformation()
      .then((info) =>
        identifyThrottler(bucketCount(info.session_start_limit.max_concurrency), startup),
      );
    throttlers.set(manager, throttler);
    // A failed build must not stay cached: the next reconnect fetches again.
    void throttler.catch(() => {
      if (throttlers.get(manager) === throttler) throttlers.delete(manager);
    });
    return throttler;
  };
}

function identifyThrottler(concurrency: number, startup: AbortSignal): IIdentifyThrottler {
  const buckets = new Map<number, { next: number; tail: Promise<void> }>();
  return {
    async waitForIdentify(id, shardSignal) {
      const signal = AbortSignal.any([startup, shardSignal]);
      const key = id % concurrency;
      const bucket = buckets.get(key) ?? { next: 0, tail: Promise.resolve() };
      const previous = bucket.tail;
      const { promise, resolve } = Promise.withResolvers<void>();
      bucket.tail = promise;
      buckets.set(key, bucket);
      try {
        await previous;
        signal.throwIfAborted();
        const remaining = bucket.next - performance.now();
        if (remaining > 0) {
          const waitMs = Math.ceil(remaining + Math.random() * IDENTIFY_JITTER_MS);
          await waitForDiscordGateway(waitMs, signal);
        }
        signal.throwIfAborted();
        bucket.next = performance.now() + IDENTIFY_INTERVAL_MS;
      } finally {
        resolve();
      }
    },
  };
}

export async function waitForDiscordGateway(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  const abort = () => {
    clearTimeout(timer);
    reject(new Error("Discord gateway wait cancelled"));
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await promise;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

class StartupShardContext extends SimpleContextFetchingStrategy {
  constructor(
    manager: WebSocketManager,
    options: ConstructorParameters<typeof SimpleContextFetchingStrategy>[1],
    private readonly startup: AbortSignal,
  ) {
    super(manager, options);
  }

  override async retrieveSessionInfo(id: number) {
    if (this.startup.aborted) return parkAbortedDial();
    const session = await super.retrieveSessionInfo(id);
    return this.startup.aborted ? parkAbortedDial() : session;
  }
}

function parkAbortedDial() {
  // A recovery already in backoff cannot reject because the SDK does not catch it.
  return new Promise<never>(() => {});
}

class StartupShard extends WebSocketShard {
  constructor(
    context: StartupShardContext,
    id: number,
    private readonly startup: AbortSignal,
  ) {
    super(context, id);
  }

  override async destroy(options?: WebSocketShardDestroyOptions) {
    // Aborting the SDK's Hello or Ready wait otherwise schedules recovery.
    if (this.startup.aborted && options?.recover !== undefined) return;
    await super.destroy(options);
  }

  abort(error: Error) {
    // The SDK only closes OPEN sockets and leaves the initial connect wait pending.
    const socket: unknown = Reflect.get(this, "connection");
    if (socket instanceof WebSocket) {
      socket.once("error", () => {});
      socket.terminate();
    }
    // Identify is listening for Closed, which SDK teardown skips for terminated sockets.
    this.emit(WebSocketShardEvents.Closed, { code: 1000 });
    this.emit(WebSocketShardEvents.Error, { error });
  }
}
