import { Readable } from "node:stream";
import {
  Client,
  DefaultRestOptions,
  DiscordAPIError,
  GatewayIntentBits,
  RateLimitError,
  RESTJSONErrorCodes,
  type GuildBasedChannel,
  type Message,
  type REST,
  type RESTOptions,
  type TextBasedChannel,
} from "discord.js";
import { Routes } from "discord-api-types/v10";
import { reportFailure } from "../../failures/index.js";
import { resolveDiscordMessageThread } from "../../discord/message-thread.js";
import { DiscordSnowflakeSchema } from "../../discord/snowflake.js";
import { normalizeDiscordEmbeds } from "./embeds.js";
import { NormalizedDiscordContextMessageSchema } from "./events.js";
import type { NormalizedDiscordContextMessage } from "./events.js";
import {
  createDiscordGatewayStrategy,
  createDiscordIdentifyThrottler,
  waitForDiscordGateway,
} from "./gateway-strategy.js";

type DiscordGatewayFailure =
  | "authenticationFailed"
  | "invalidShard"
  | "shardingRequired"
  | "invalidApiVersion"
  | "invalidIntents"
  | "disallowedIntents";

type DiscordGatewayFailureCode = "credentialsRejected" | "permissionMissing" | "internal";

const UNRECOVERABLE_GATEWAY_FAILURES = new Map<
  number,
  { failure: DiscordGatewayFailure; code: DiscordGatewayFailureCode }
>([
  [4004, { failure: "authenticationFailed", code: "credentialsRejected" }],
  [4010, { failure: "invalidShard", code: "internal" }],
  [4011, { failure: "shardingRequired", code: "internal" }],
  [4012, { failure: "invalidApiVersion", code: "internal" }],
  [4013, { failure: "invalidIntents", code: "internal" }],
  [4014, { failure: "disallowedIntents", code: "permissionMissing" }],
]);

class DiscordGatewayError extends Error {
  override readonly name = "DiscordGatewayError";

  constructor(
    readonly gatewayCloseCode: number,
    readonly gatewayFailure: DiscordGatewayFailure,
    readonly code: DiscordGatewayFailureCode,
    options?: ErrorOptions,
  ) {
    super("Discord gateway rejected the connection", options);
  }
}

export const DISCORD_LOGIN_TIMEOUT_MS = 15_000;
const DISCORD_DESTROY_GRACE_MS = 1_000;
const DISCORD_DISCOVERY_RETRY_FLOOR_MS = 100;
const DISCORD_DISCOVERY_RETRY_FALLBACK_MS = 1_000;
const DISCORD_DISCOVERY_MAX_RETRIES = 30;
const MAX_TIMER_MS = 2_147_483_647;

export class DiscordLoginTimeoutError extends Error {
  override readonly name = "DiscordLoginTimeoutError";

  constructor(readonly timeoutMs: number) {
    super(`Discord gateway did not finish login within ${timeoutMs} ms`);
  }
}

// Failures that mean Discord is slow or throttling, not misconfigured: they leave only
// Discord unavailable instead of stopping Hub.
export function isDiscordStartupUnavailable(error: unknown): boolean {
  return error instanceof DiscordLoginTimeoutError || error instanceof RateLimitError;
}

interface LoginStartup {
  cancellation: AbortController;
  deadline: ReturnType<typeof createLoginDeadline> | undefined;
}

function createLoginDeadline(baseMs: number) {
  const startedAt = performance.now();
  const { promise, reject } = Promise.withResolvers<never>();
  let timer: NodeJS.Timeout;
  let budgetMs = baseMs;

  function schedule(remainingMs: number) {
    return setTimeout(() => reject(new DiscordLoginTimeoutError(budgetMs)), remainingMs);
  }

  function allow(extraMs: number) {
    const elapsedMs = Math.floor(performance.now() - startedAt);
    if (extraMs === 0 || elapsedMs >= budgetMs) return;
    budgetMs = Math.min(baseMs + extraMs, MAX_TIMER_MS);
    clearTimeout(timer);
    timer = schedule(budgetMs - elapsedMs);
  }

  timer = schedule(baseMs);
  return { promise, allow, clear: () => clearTimeout(timer) };
}

async function loginWithDeadline(
  client: Client,
  options: CreateDiscordBotClientOptions,
  startup: LoginStartup,
) {
  const deadline = createLoginDeadline(
    Math.min(options.loginTimeoutMs ?? DISCORD_LOGIN_TIMEOUT_MS, MAX_TIMER_MS),
  );
  startup.deadline = deadline;
  try {
    const login = client.login(options.token);
    try {
      await Promise.race([login, deadline.promise]);
    } catch (error) {
      if (error instanceof DiscordLoginTimeoutError) {
        startup.cancellation.abort(error);
        await abandonLogin(client, login);
      }
      throw error;
    }
  } finally {
    deadline.clear();
    startup.deadline = undefined;
  }
}

async function abandonLogin(client: Client, login: Promise<unknown>): Promise<void> {
  const destroy = async () => {
    try {
      await client.destroy();
    } catch {
      // The client is being discarded; a failed teardown changes nothing.
    }
  };
  // A login that completes after the deadline must not revive the abandoned client.
  void login.then(destroy, () => undefined);
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DISCORD_DESTROY_GRACE_MS).unref();
  });
  try {
    await Promise.race([destroy(), grace]);
  } finally {
    clearTimeout(timer);
  }
}

function discordGatewayError(closeCode: number, cause: unknown): DiscordGatewayError | undefined {
  const classification = UNRECOVERABLE_GATEWAY_FAILURES.get(closeCode);
  if (classification === undefined) return undefined;
  return new DiscordGatewayError(closeCode, classification.failure, classification.code, {
    cause,
  });
}

export interface DiscordReactionInput {
  channelId: string;
  messageId: string;
  emoji: string;
}

export interface DiscordPostInput {
  channelId: string;
  threadId?: string | null;
  content: string;
}

export interface DiscordConversationReplyInput extends DiscordPostInput {
  messageId: string;
}

export interface DiscordBotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  getSelfUserId(): string;
  createReaction(input: DiscordReactionInput): Promise<void>;
  deleteOwnReaction(input: DiscordReactionInput): Promise<void>;
  sendChannelMessage(input: DiscordPostInput): Promise<void>;
  sendConversationReply(input: DiscordConversationReplyInput): Promise<void>;
  readMessage(input: {
    channelId: string;
    messageId: string;
  }): Promise<NormalizedDiscordContextMessage>;
  readThreadMessages(input: {
    channelId: string;
    beforeMessageId: string;
  }): Promise<NormalizedDiscordContextMessage[]>;
  onMessageCreate(handler: DiscordRawMessageHandler): () => void;
  onGuildDelete(handler: DiscordGuildDeleteHandler): () => void;
}

export type DiscordRawMessageHandler = (message: Message) => Promise<void>;
export type DiscordGuildDeleteHandler = (guild: {
  id: string;
  unavailable: boolean;
}) => Promise<void>;

type DiscordSendableChannel = TextBasedChannel & {
  send: (...args: unknown[]) => Promise<unknown>;
};

type DiscordReadableThread = TextBasedChannel & {
  fetchStarterMessage(): Promise<Message | null>;
};

const DISCORD_THREAD_CONTEXT_LIMIT = 50;

export interface CreateDiscordBotClientOptions {
  token: string;
  clientId?: string;
  client?: Client;
  loginTimeoutMs?: number;
  restOptions?: Pick<RESTOptions, "api">;
}

export function createDiscordBotClient(
  options: CreateDiscordBotClientOptions,
): DiscordBotClient & { readonly rest: REST } {
  const startup: LoginStartup = { cancellation: new AbortController(), deadline: undefined };
  const signal = startup.cancellation.signal;
  const api = options.restOptions?.api;
  const client =
    options.client ??
    new Client({
      rest: {
        ...(api === undefined ? {} : { api }),
        makeRequest: gatewayDiscoveryTransport(signal),
        // Backstop for a 429 the wrapper stops retrying: the SDK's own wait ignores the startup signal.
        rejectOnRateLimit: [Routes.gatewayBot()],
      },
      ws: {
        buildStrategy: (manager) =>
          createDiscordGatewayStrategy(manager, signal, (extraMs) => {
            startup.deadline?.allow(extraMs);
          }),
        buildIdentifyThrottler: createDiscordIdentifyThrottler(signal),
      },
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
    });
  if (options.client === undefined) client.rest.setToken(options.token);
  return {
    rest: client.rest,
    ...discordLifecycle(client, options, startup),
    ...discordMessageOperations(client),
    ...discordSubscriptions(client, options, signal),
  };
}

function gatewayDiscoveryTransport(startup: AbortSignal): RESTOptions["makeRequest"] {
  return async (url, init) => {
    if (!new URL(url).pathname.endsWith(Routes.gatewayBot())) {
      return DefaultRestOptions.makeRequest(url, init);
    }

    const signal = init.signal == null ? startup : AbortSignal.any([startup, init.signal]);
    try {
      for (let retries = 0; ; retries += 1) {
        startup.throwIfAborted();
        const response = await DefaultRestOptions.makeRequest(url, { ...init, signal });
        // REST may retry these statuses without consuming the body.
        if (response.status === 429 || response.status >= 500) await cancelDiscoveryBody(response);
        // The signal only aborts on a login timeout, so later refetches need their own bound.
        if (response.status !== 429 || retries >= DISCORD_DISCOVERY_MAX_RETRIES) return response;
        await waitForDiscordGateway(retryAfterMs(response.headers), startup);
      }
    } catch (error) {
      // REST retries AbortError. Return the deadline error instead.
      startup.throwIfAborted();
      throw error;
    }
  };
}

type DiscoveryResponse = Awaited<ReturnType<RESTOptions["makeRequest"]>>;

async function cancelDiscoveryBody({ body }: DiscoveryResponse) {
  if (body instanceof Readable) {
    body.once("error", () => {});
    body.destroy();
  } else {
    await body?.cancel();
  }
}

function retryAfterMs(headers: DiscoveryResponse["headers"]): number {
  const header = headers.get("Retry-After") ?? headers.get("X-RateLimit-Reset-After");
  const seconds = header === null ? Number.NaN : Number(header);
  // A response that names no usable delay must not turn into a request loop.
  if (Number.isNaN(seconds)) return DISCORD_DISCOVERY_RETRY_FALLBACK_MS;
  // Node treats overflowing timer durations as 1 ms.
  return Math.min(Math.max(DISCORD_DISCOVERY_RETRY_FLOOR_MS, seconds * 1_000), MAX_TIMER_MS);
}

function discordSubscriptions(
  client: Client,
  options: CreateDiscordBotClientOptions,
  startup: AbortSignal,
): Pick<DiscordBotClient, "onMessageCreate" | "onGuildDelete"> {
  const handlers = new Set<DiscordRawMessageHandler>();
  const guildDeleteHandlers = new Set<DiscordGuildDeleteHandler>();
  client.on("messageCreate", (message: Message) => {
    if (startup.aborted) return;
    void Promise.all(Array.from(handlers, (handler) => handler(message))).catch(
      (error: unknown) => {
        reportFailure(
          error,
          { operation: "discord.event.handoff", component: "triggers", provider: "discord" },
          {
            scrubValues: [options.token],
            diagnostic: {
              deliveryId: `discord-${message.id}`,
              guildId: message.guildId,
              channelId: message.channelId,
            },
          },
        );
      },
    );
  });
  client.on("guildDelete", (guild) => {
    if (startup.aborted) return;
    const guildId = DiscordSnowflakeSchema.parse(guild.id);
    void Promise.all(
      Array.from(guildDeleteHandlers, (handler) =>
        handler({ id: guildId, unavailable: !guild.available }),
      ),
    ).catch((error: unknown) =>
      reportFailure(
        error,
        { operation: "discord.guild-delete.handoff", component: "triggers", provider: "discord" },
        { scrubValues: [options.token], diagnostic: { guildId } },
      ),
    );
  });

  return {
    onMessageCreate(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    onGuildDelete(handler) {
      guildDeleteHandlers.add(handler);
      return () => guildDeleteHandlers.delete(handler);
    },
  };
}

function discordLifecycle(
  client: Client,
  options: CreateDiscordBotClientOptions,
  loginStartup: LoginStartup,
): Pick<DiscordBotClient, "start" | "stop" | "getSelfUserId"> {
  let started = false;
  let startup: Promise<void> | undefined;

  async function startClient() {
    let gatewayCloseCode: number | undefined;
    const observeGatewayClose = (event: { code: number }) => {
      gatewayCloseCode = event.code;
    };
    client.on("shardDisconnect", observeGatewayClose);
    try {
      await loginWithDeadline(client, options, loginStartup);
      started = true;
    } catch (error) {
      if (error instanceof DiscordLoginTimeoutError) throw error;
      const classified =
        gatewayCloseCode === undefined ? undefined : discordGatewayError(gatewayCloseCode, error);
      throw classified ?? error;
    } finally {
      client.off("shardDisconnect", observeGatewayClose);
    }
  }

  return {
    async start() {
      loginStartup.cancellation.signal.throwIfAborted();
      if (started) return;
      startup ??= startClient().finally(() => {
        startup = undefined;
      });
      await startup;
    },
    async stop() {
      if (!started) {
        return;
      }
      await client.destroy();
      started = false;
    },
    getSelfUserId() {
      const id = options.clientId ?? client.user?.id;
      if (id === undefined) {
        throw new Error("discord bot client has not received a self user yet");
      }
      return DiscordSnowflakeSchema.parse(id);
    },
  };
}

function discordMessageOperations(
  client: Client,
): Pick<
  DiscordBotClient,
  | "createReaction"
  | "deleteOwnReaction"
  | "sendChannelMessage"
  | "sendConversationReply"
  | "readMessage"
  | "readThreadMessages"
> {
  const pendingReplyDestinations = new Map<string, Promise<DiscordSendableChannel>>();
  return {
    async createReaction(input) {
      await ignoreDeletedMessage(async () => {
        const message = await fetchMessage(
          client,
          DiscordSnowflakeSchema.parse(input.channelId),
          DiscordSnowflakeSchema.parse(input.messageId),
        );
        await message.react(input.emoji);
      });
    },
    async deleteOwnReaction(input) {
      const channelId = DiscordSnowflakeSchema.parse(input.channelId);
      const messageId = DiscordSnowflakeSchema.parse(input.messageId);
      await ignoreDeletedMessage(async () => {
        await client.rest.delete(
          Routes.channelMessageOwnReaction(channelId, messageId, input.emoji),
        );
      });
    },
    async sendChannelMessage(input) {
      const channelId = DiscordSnowflakeSchema.parse(input.threadId ?? input.channelId);
      const channel = await client.channels.fetch(channelId);
      if (channel === null || !isSendableChannel(channel)) {
        throw new Error(`discord channel not sendable: ${channelId}`);
      }
      await channel.send({ content: input.content, allowedMentions: { parse: [] } });
    },
    async sendConversationReply(input) {
      const channel =
        input.threadId === undefined || input.threadId === null
          ? await resolveReplyDestination(client, input, pendingReplyDestinations)
          : await fetchSendableChannel(client, input.threadId);
      await channel.send({ content: input.content, allowedMentions: { parse: [] } });
    },
    async readMessage(input) {
      const message = await fetchMessage(
        client,
        DiscordSnowflakeSchema.parse(input.channelId),
        DiscordSnowflakeSchema.parse(input.messageId),
      );
      return normalizeContextMessage(message);
    },
    readThreadMessages(input) {
      return readThreadMessages(client, input);
    },
  };
}

async function readThreadMessages(
  client: Client,
  input: Parameters<DiscordBotClient["readThreadMessages"]>[0],
): ReturnType<DiscordBotClient["readThreadMessages"]> {
  const channelId = DiscordSnowflakeSchema.parse(input.channelId);
  const beforeMessageId = DiscordSnowflakeSchema.parse(input.beforeMessageId);
  const channel = await client.channels.fetch(channelId);
  if (channel === null || !isThreadChannel(channel)) {
    throw new Error(`discord channel is not a readable thread: ${input.channelId}`);
  }
  const [starter, page] = await Promise.all([
    channel.fetchStarterMessage(),
    channel.messages.fetch({ before: beforeMessageId, limit: DISCORD_THREAD_CONTEXT_LIMIT }),
  ]);
  if (starter === null) throw new Error("Discord thread starter unavailable");
  const replies = Array.from(page.values())
    .filter((message) => message.id !== beforeMessageId && message.id !== starter.id)
    .map(normalizeContextMessage)
    .sort(compareThreadMessages)
    .slice(-(DISCORD_THREAD_CONTEXT_LIMIT - 1));
  return [normalizeContextMessage(starter), ...replies];
}

async function ignoreDeletedMessage(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage) {
      return;
    }
    throw error;
  }
}

async function resolveReplyDestination(
  client: Client,
  input: DiscordConversationReplyInput,
  pending: Map<string, Promise<DiscordSendableChannel>>,
): Promise<DiscordSendableChannel> {
  const channelId = DiscordSnowflakeSchema.parse(input.channelId);
  const messageId = DiscordSnowflakeSchema.parse(input.messageId);
  const key = `${channelId}:${messageId}`;
  const existing = pending.get(key);
  if (existing !== undefined) return existing;

  const resolution = (async () => {
    const message = await fetchMessage(client, channelId, messageId);
    const thread = await resolveDiscordMessageThread({
      hasThread: message.hasThread,
      readThread: () => fetchSendableChannel(client, messageId),
      createThread: () => message.startThread({ name: createThreadName(message.content) }),
    });
    if (!isSendableChannel(thread)) throw new Error(`discord channel not sendable: ${thread.id}`);
    return thread;
  })();
  pending.set(key, resolution);
  try {
    return await resolution;
  } finally {
    pending.delete(key);
  }
}

async function fetchSendableChannel(
  client: Client,
  channelId: string,
): Promise<DiscordSendableChannel> {
  const parsedChannelId = DiscordSnowflakeSchema.parse(channelId);
  const channel = await client.channels.fetch(parsedChannelId);
  if (channel === null || !isSendableChannel(channel)) {
    throw new Error(`discord channel not sendable: ${parsedChannelId}`);
  }
  return channel;
}

async function fetchMessage(
  client: Client,
  channelId: string,
  messageId: string,
): Promise<Message> {
  const channel = await client.channels.fetch(channelId);
  if (channel === null || !isTextChannel(channel)) {
    throw new Error(`discord channel not readable: ${channelId}`);
  }
  return channel.messages.fetch(messageId);
}

function isTextChannel(channel: GuildBasedChannel | TextBasedChannel): channel is TextBasedChannel {
  return "messages" in channel;
}

function isThreadChannel(
  channel: GuildBasedChannel | TextBasedChannel,
): channel is DiscordReadableThread {
  return (
    isTextChannel(channel) &&
    typeof channel.isThread === "function" &&
    channel.isThread() &&
    typeof Reflect.get(channel, "fetchStarterMessage") === "function"
  );
}

function isSendableChannel(
  channel: GuildBasedChannel | TextBasedChannel,
): channel is DiscordSendableChannel {
  return "send" in channel && typeof Reflect.get(channel, "send") === "function";
}

function createThreadName(content: string): string {
  const name = content
    .replaceAll(/<@!?\d+>/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 50)
    .trim();

  return name.length === 0 ? "paseo response" : name;
}

function normalizeContextMessage(message: Message): NormalizedDiscordContextMessage {
  const embeds = normalizeDiscordEmbeds(message.embeds);
  return NormalizedDiscordContextMessageSchema.parse({
    id: message.id,
    channelId: message.channelId,
    content: message.content,
    author: {
      id: message.author.id,
      username: message.author.username,
      bot: message.author.bot,
    },
    createdAt: message.createdAt.toISOString(),
    attachments: Array.from(message.attachments.values(), (attachment) => ({
      id: attachment.id,
      filename: attachment.name,
      url: attachment.url,
      contentType: attachment.contentType,
      size: attachment.size,
    })),
    ...(embeds.length === 0 ? {} : { embeds }),
    referencedMessage:
      message.reference === null || message.reference.messageId === undefined
        ? null
        : {
            id: message.reference.messageId,
            channelId: message.reference.channelId,
            guildId: message.reference.guildId ?? null,
          },
  });
}

function compareThreadMessages(
  left: NormalizedDiscordContextMessage,
  right: NormalizedDiscordContextMessage,
): number {
  const createdAtDifference = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return createdAtDifference === 0
    ? left.id.localeCompare(right.id, undefined, { numeric: true })
    : createdAtDifference;
}
