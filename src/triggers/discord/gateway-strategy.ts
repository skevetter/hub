import {
  SimpleContextFetchingStrategy,
  SimpleShardingStrategy,
  WebSocketShard,
  WebSocketShardEvents,
  managerToFetchingStrategyOptions,
  type IShardingStrategy,
  type WebSocketManager,
  type WebSocketShardDestroyOptions,
  type WebSocketShardEventsMap,
} from "@discordjs/ws";
import { WebSocket } from "ws";

export function createDiscordGatewayStrategy(
  manager: WebSocketManager,
  startup: AbortSignal,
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
    this.emit(WebSocketShardEvents.Error, { error });
  }
}
