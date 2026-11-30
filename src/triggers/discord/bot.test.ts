import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DiscordAPIError, RESTJSONErrorCodes, Client } from "discord.js";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { DiscordLoginTimeoutError, createDiscordBotClient } from "./bot.js";
import type { DiscordEmbedSource } from "./embeds.js";

describe("Discord bot client login deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function silentClient(destroy: () => Promise<void> = async () => undefined) {
    const login = Promise.withResolvers<string>();
    const client = new Client({
      intents: [],
      rest: { hashSweepInterval: 0, handlerSweepInterval: 0 },
    });
    const loginSpy = vi.spyOn(client, "login").mockReturnValue(login.promise);
    const destroySpy = vi.spyOn(client, "destroy").mockImplementation(destroy);
    return { client, login, spies: { login: loginSpy, destroy: destroySpy } };
  }

  it("destroys the client at 15 seconds and keeps that timeout terminal", async () => {
    const { client, spies } = silentClient();
    const bot = createDiscordBotClient({ token: "token", client });
    const originalListeners = client.listenerCount("shardDisconnect");
    let timeout: DiscordLoginTimeoutError | undefined;
    const outcome = assert.rejects(bot.start(), (error: unknown) => {
      assert.ok(error instanceof DiscordLoginTimeoutError);
      assert.equal(error.timeoutMs, 15_000);
      timeout = error;
      return true;
    });

    await vi.advanceTimersByTimeAsync(14_999);
    assert.equal(spies.destroy.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(spies.destroy.mock.calls.length, 1);
    await outcome;

    assert.equal(client.listenerCount("shardDisconnect"), originalListeners);
    await bot.stop();
    await assert.rejects(bot.start(), (error: unknown) => error === timeout);
    assert.equal(spies.login.mock.calls.length, 1);
    assert.equal(spies.destroy.mock.calls.length, 1);
  });

  it("destroys a late login again and suppresses its events", async () => {
    const { client, login, spies } = silentClient();
    const bot = createDiscordBotClient({ token: "token", client, loginTimeoutMs: 20 });
    const onMessage = vi.fn(async () => undefined);
    const onGuildDelete = vi.fn(async () => undefined);
    bot.onMessageCreate(onMessage);
    bot.onGuildDelete(onGuildDelete);

    const outcome = assert.rejects(bot.start(), {
      name: "DiscordLoginTimeoutError",
      timeoutMs: 20,
    });
    await vi.advanceTimersByTimeAsync(20);
    await outcome;
    login.resolve("late");
    const emit = client.emit.bind(client);
    Reflect.apply(emit, undefined, ["messageCreate", {}]);
    Reflect.apply(emit, undefined, ["guildDelete", { id: "100", available: true }]);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(spies.destroy.mock.calls.length, 2);
    assert.equal(onMessage.mock.calls.length, 0);
    assert.equal(onGuildDelete.mock.calls.length, 0);
  });

  it("handles a late login rejection without further teardown", async () => {
    const { client, login, spies } = silentClient();
    const bot = createDiscordBotClient({ token: "token", client, loginTimeoutMs: 20 });
    const outcome = assert.rejects(bot.start(), DiscordLoginTimeoutError);
    await vi.advanceTimersByTimeAsync(20);
    await outcome;
    login.reject(new Error("late login failure"));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(spies.destroy.mock.calls.length, 1);
  });

  it("does not wait forever for a client that cannot be destroyed", async () => {
    const { client } = silentClient(() => new Promise(() => undefined));
    const bot = createDiscordBotClient({ token: "token", client, loginTimeoutMs: 20 });

    const outcome = assert.rejects(bot.start(), DiscordLoginTimeoutError);
    await vi.advanceTimersByTimeAsync(20 + 1_000);
    await outcome;
  });

  it("starts normally and clears the deadline when login succeeds in time", async () => {
    const { client, login, spies } = silentClient();
    const bot = createDiscordBotClient({ token: "token", client, loginTimeoutMs: 20 });

    const started = bot.start();
    login.resolve("ok");
    await started;

    assert.equal(vi.getTimerCount(), 0);
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(spies.destroy.mock.calls.length, 0);
  });
});

describe("Discord bot client", () => {
  it("classifies a disallowed-intents gateway close from its structured code", async () => {
    const canary = "gateway-login-secret-3f72";
    const client = new FakeGatewayClient(4014, new Error(canary));
    const bot = createDiscordBotClient({
      token: canary,
      clientId: "900",
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- focused event-compatible client double
      client: client as unknown as Client,
    });

    await assert.rejects(bot.start(), (error: unknown) => {
      if (!(error instanceof Error)) return false;
      return (
        error.name === "DiscordGatewayError" &&
        Reflect.get(error, "code") === "permissionMissing" &&
        Reflect.get(error, "gatewayCloseCode") === 4014 &&
        Reflect.get(error, "gatewayFailure") === "disallowedIntents"
      );
    });
  });

  it.each([
    [4004, "credentialsRejected"],
    [4013, "internal"],
    [4014, "permissionMissing"],
  ] as const)("maps unrecoverable gateway close %i to %s", async (closeCode, expectedCode) => {
    const client = new FakeGatewayClient(closeCode, new Error("ignored"));
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- focused event-compatible client double
      client: client as unknown as Client,
    });

    await assert.rejects(
      bot.start(),
      (error: unknown) => error instanceof Error && Reflect.get(error, "code") === expectedCode,
    );
  });

  it.each([4008, 4009])("does not misclassify recoverable gateway close %i", async (closeCode) => {
    const original = new Error("recoverable close");
    const client = new FakeGatewayClient(closeCode, original);
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- focused event-compatible client double
      client: client as unknown as Client,
    });

    // Discord.js reconnects or resumes these; presenting them as a durable setup fault would lie.
    await assert.rejects(bot.start(), (error: unknown) => error === original);
  });

  it("registers its gateway handlers immediately and cleans up the login observer", async () => {
    const client = new Client({ intents: [] });
    const originalDisconnectListeners = client.listenerCount("shardDisconnect");
    client.login = () => Promise.reject(new Error("recoverable close"));
    const bot = createDiscordBotClient({ token: "token", client });
    assert.equal(client.listenerCount("messageCreate"), 1);
    assert.equal(client.listenerCount("guildDelete"), 1);
    assert.throws(() => bot.getSelfUserId(), {
      message: "discord bot client has not received a self user yet",
    });

    const guilds: unknown[] = [];
    const unsubscribe = bot.onGuildDelete(async (guild) => {
      guilds.push(guild);
    });
    const emit = client.emit.bind(client);
    Reflect.apply(emit, undefined, ["guildDelete", { id: "100", available: false }]);
    unsubscribe();
    Reflect.apply(emit, undefined, ["guildDelete", { id: "101", available: true }]);
    assert.deepEqual(guilds, [{ id: "100", unavailable: true }]);
    await assert.rejects(bot.start(), { message: "recoverable close" });
    assert.equal(client.listenerCount("shardDisconnect"), originalDisconnectListeners);
  });

  it("disables all mention parsing when sending channel messages", async () => {
    const channel = new FakeSendableChannel();
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel),
    });

    await bot.sendChannelMessage({
      channelId: "200",
      threadId: null,
      content: "@everyone hello <@400>",
    });

    assert.deepEqual(channel.sentPayloads, [
      {
        content: "@everyone hello <@400>",
        allowedMentions: { parse: [] },
      },
    ]);
  });

  it("creates one thread and sends repeated conversation replies into it", async () => {
    const channel = new FakeSendableChannel({
      message: new FakeMessage("<@123456789012345678> summarize the release notes and next steps"),
    });
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel),
    });

    await Promise.all([
      bot.sendConversationReply({
        channelId: "200",
        threadId: null,
        messageId: "300",
        content: "done",
      }),
      bot.sendConversationReply({
        channelId: "200",
        threadId: null,
        messageId: "300",
        content: "more detail",
      }),
    ]);
    await bot.sendConversationReply({
      channelId: "200",
      threadId: null,
      messageId: "300",
      content: "final detail",
    });

    assert.deepEqual(channel.sentPayloads, []);
    assert.deepEqual(channel.message?.startedThreads, [
      { name: "summarize the release notes and next steps" },
    ]);
    const createdThread = channel.message?.thread;
    assert.ok(createdThread);
    assert.deepEqual(createdThread.sentPayloads, [
      { content: "done", allowedMentions: { parse: [] } },
      { content: "more detail", allowedMentions: { parse: [] } },
      { content: "final detail", allowedMentions: { parse: [] } },
    ]);
  });

  it("reuses a thread already attached to the triggering channel message", async () => {
    const existingThread = new FakeSendableChannel();
    const message = new FakeMessage("question", existingThread);
    const channel = new FakeSendableChannel({ message });
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel),
    });

    await bot.sendConversationReply({
      channelId: "200",
      threadId: null,
      messageId: "300",
      content: "existing thread reply",
    });

    assert.deepEqual(message.startedThreads, []);
    assert.deepEqual(existingThread.sentPayloads, [
      { content: "existing thread reply", allowedMentions: { parse: [] } },
    ]);
  });

  it("sends directly to the existing thread when replying from a thread", async () => {
    const channel = new FakeSendableChannel();
    const thread = new FakeSendableChannel();
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel, thread),
    });

    await bot.sendConversationReply({
      channelId: "200",
      threadId: "207",
      messageId: "300",
      content: "thread reply",
    });
    await bot.sendConversationReply({
      channelId: "200",
      threadId: "207",
      messageId: "300",
      content: "second thread reply",
    });

    assert.deepEqual(channel.sentPayloads, []);
    assert.deepEqual(thread.sentPayloads, [
      { content: "thread reply", allowedMentions: { parse: [] } },
      { content: "second thread reply", allowedMentions: { parse: [] } },
    ]);
  });

  it("keeps the thread starter ahead of the latest replies in context", async () => {
    const starter = contextMessage("200", "100", "root request", 0);
    const replies = Array.from({ length: 50 }, (_, index) =>
      contextMessage(String(250 + index), "207", `reply-${index + 1}`, index + 1),
    );
    const thread = new FakeReadableThread(starter, replies);
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(new FakeSendableChannel(), thread),
    });

    const messages = await bot.readThreadMessages({
      channelId: "207",
      beforeMessageId: "300",
    });

    assert.equal(messages.length, 50);
    assert.deepEqual(
      messages.map((message) => message.content),
      ["root request", ...replies.slice(1).map((message) => message.content)],
    );
    assert.deepEqual(thread.historyRequests, [{ before: "300", limit: 50 }]);
    assert.equal(thread.starterReads, 1);
  });

  it("keeps embeds on the thread starter and on replies", async () => {
    const embed: DiscordEmbedSource = {
      title: "Deploy failed",
      description: "The production deploy exited with code 1",
      url: "https://ci.example.test/runs/42",
      author: { name: "CI" },
      fields: [{ name: "Branch", value: "main" }],
      footer: { text: "Run 42" },
    };
    const starter = { ...contextMessage("200", "100", "", 0), embeds: [embed] };
    const embedReply = { ...contextMessage("250", "207", "", 1), embeds: [embed] };
    const plainReply = contextMessage("251", "207", "thanks", 2);
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(
        new FakeSendableChannel(),
        new FakeReadableThread(starter, [embedReply, plainReply]),
      ),
    });

    const messages = await bot.readThreadMessages({ channelId: "207", beforeMessageId: "300" });

    const expected = {
      title: "Deploy failed",
      description: "The production deploy exited with code 1",
      url: "https://ci.example.test/runs/42",
      author: "CI",
      fields: [{ name: "Branch", value: "main" }],
      footer: "Run 42",
    };
    assert.deepEqual(
      messages.map((message) => message.embeds),
      [[expected], [expected], undefined],
    );
  });

  it("rejects thread context when Discord cannot provide its starter", async () => {
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(new FakeSendableChannel(), new FakeReadableThread(null, [])),
    });

    await assert.rejects(
      () => bot.readThreadMessages({ channelId: "207", beforeMessageId: "300" }),
      /thread starter unavailable/u,
    );
  });

  it("rejects invalid snowflakes before calling Discord", async () => {
    const channel = new FakeSendableChannel();
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel),
    });

    await assert.rejects(
      () => bot.sendChannelMessage({ channelId: "0", content: "invalid" }),
      /Invalid string/u,
    );
    await assert.rejects(
      () => bot.createReaction({ channelId: "200", messageId: "message", emoji: "eyes" }),
      /Invalid string/u,
    );
    assert.deepEqual(channel.sentPayloads, []);
  });

  it("treats reactions to a deleted message as already converged", async () => {
    const missingMessage = new DiscordAPIError(
      { code: RESTJSONErrorCodes.UnknownMessage, message: "Unknown Message" },
      RESTJSONErrorCodes.UnknownMessage,
      404,
      "PUT",
      "https://discord.test/channels/200/messages/300/reactions/%E2%9C%85/@me",
      { body: null, files: [] },
    );
    const channel = new FakeSendableChannel({ messageFetchError: missingMessage });
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel, undefined, { deleteReactionError: missingMessage }),
    });

    await bot.createReaction({ channelId: "200", messageId: "300", emoji: "✅" });
    await bot.deleteOwnReaction({ channelId: "200", messageId: "300", emoji: "⏳" });
  });

  it("preserves other reaction failures for retry", async () => {
    const unavailable = new Error("Discord unavailable");
    const channel = new FakeSendableChannel({ messageFetchError: unavailable });
    const bot = createDiscordBotClient({
      token: "token",
      clientId: "900",
      client: createFakeClient(channel, undefined, { deleteReactionError: unavailable }),
    });

    await assert.rejects(
      bot.createReaction({ channelId: "200", messageId: "300", emoji: "✅" }),
      (error: unknown) => error === unavailable,
    );
    await assert.rejects(
      bot.deleteOwnReaction({ channelId: "200", messageId: "300", emoji: "⏳" }),
      (error: unknown) => error === unavailable,
    );
  });
});

class FakeSendableChannel {
  readonly sentPayloads: unknown[] = [];
  readonly messages: { fetch: (messageId: string) => Promise<FakeMessage> };

  constructor(readonly options: { message?: FakeMessage; messageFetchError?: Error } = {}) {
    this.messages = {
      fetch: async (messageId: string) => {
        assert.equal(messageId, "300");
        if (this.options.messageFetchError !== undefined) {
          throw this.options.messageFetchError;
        }
        if (this.options.message === undefined) {
          throw new Error("message unavailable");
        }
        return this.options.message;
      },
    };
  }

  get message(): FakeMessage | undefined {
    return this.options.message;
  }

  async send(payload: unknown): Promise<void> {
    this.sentPayloads.push(payload);
  }
}

class FakeReadableThread {
  readonly historyRequests: unknown[] = [];
  starterReads = 0;
  readonly messages = {
    fetch: (request: unknown) => {
      this.historyRequests.push(request);
      return Promise.resolve(new Map(this.replies.map((message) => [message.id, message])));
    },
  };

  constructor(
    private readonly starter: FakeContextMessage | null,
    private readonly replies: FakeContextMessage[],
  ) {}

  isThread(): boolean {
    return true;
  }

  fetchStarterMessage(): Promise<FakeContextMessage | null> {
    this.starterReads += 1;
    return Promise.resolve(this.starter);
  }
}

interface FakeContextMessage {
  id: string;
  channelId: string;
  content: string;
  author: { id: string; username: string; bot: boolean };
  createdAt: Date;
  attachments: Map<string, never>;
  embeds: readonly DiscordEmbedSource[];
  reference: null;
}

function contextMessage(
  id: string,
  channelId: string,
  content: string,
  seconds: number,
): FakeContextMessage {
  return {
    id,
    channelId,
    content,
    author: { id: "400", username: "maintainer", bot: false },
    createdAt: new Date(1_700_000_000_000 + seconds * 1_000),
    attachments: new Map<string, never>(),
    embeds: [],
    reference: null,
  };
}

class FakeGatewayClient extends EventEmitter {
  constructor(
    private readonly closeCode: number,
    private readonly loginError: Error,
  ) {
    super();
  }

  async login(): Promise<never> {
    this.emit("shardDisconnect", { code: this.closeCode, reason: this.loginError.message }, 0);
    throw this.loginError;
  }

  destroy(): void {}
}

class FakeMessage {
  readonly startedThreads: unknown[] = [];

  constructor(
    readonly content: string,
    public thread: FakeSendableChannel | null = null,
  ) {}

  get hasThread(): boolean {
    return this.thread !== null;
  }

  async startThread(input: unknown): Promise<FakeSendableChannel> {
    this.startedThreads.push(input);
    this.thread = new FakeSendableChannel();
    return this.thread;
  }
}

function createFakeClient(
  channel: FakeSendableChannel,
  thread?: FakeSendableChannel | FakeReadableThread,
  options: { deleteReactionError?: Error } = {},
): Client {
  const fakeClient = {
    on() {
      return fakeClient;
    },
    channels: {
      async fetch(channelId: string): Promise<FakeSendableChannel | FakeReadableThread> {
        if (channelId === "207" && thread !== undefined) {
          return thread;
        }
        const attachedThread = channel.message?.thread;
        if (channelId === "300" && attachedThread !== undefined && attachedThread !== null)
          return attachedThread;
        assert.equal(channelId, "200");
        return channel;
      },
    },
    rest: {
      async delete(): Promise<void> {
        if (options.deleteReactionError !== undefined) throw options.deleteReactionError;
      },
    },
    async login(): Promise<string> {
      return "logged-in";
    },
    destroy(): void {},
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return fakeClient as unknown as Client;
}
