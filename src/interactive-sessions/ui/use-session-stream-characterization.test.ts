import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "../functions.js";
import { useSessionStream } from "./use-session-stream.js";

type LiveView = ReturnType<typeof useSessionStream>["view"];

const hooks = vi.hoisted(() => ({
  order: [] as string[],
  effects: [] as (() => () => void)[],
  snapshot: (): LiveView | undefined => undefined,
  readSession: vi.fn<() => Promise<unknown>>(),
  readHistory: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("react", () => ({
  useState: (create: () => unknown) => {
    hooks.order.push("state");
    return [create()];
  },
  useEffect: (effect: () => () => void) => {
    hooks.order.push("effect");
    hooks.effects.push(effect);
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => LiveView) => {
    hooks.order.push("store");
    hooks.snapshot = getSnapshot;
    return getSnapshot();
  },
  useMemo: (create: () => unknown) => {
    hooks.order.push("memo");
    return create();
  },
}));
vi.mock("../functions.js", () => ({
  readInteractiveSession: hooks.readSession,
  readSessionHistory: hooks.readHistory,
}));

const initial: SessionSnapshot = {
  session: {
    id: "fixture",
    title: "Session",
    state: "starting",
    stateReason: null,
    generation: 1,
    turn: 1,
    profile: { id: "profile", name: "Profile" },
    daemon: { id: "daemon", slug: "daemon", connection: "online" },
    provider: "codex",
    model: null,
    mode: null,
    startedBy: null,
    createdAt: "2026-11-20T00:00:00Z",
    lastActivityAt: "2026-11-20T00:00:00Z",
    closedAt: null,
  },
  hubSeq: 1,
  messages: [],
  participants: [],
  capabilities: {
    send: true,
    close: true,
    stop: true,
    replaceAgent: true,
    manageParticipants: true,
  },
};

class FakeSource extends EventTarget {
  static readonly opened: FakeSource[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeSource.opened.push(this);
  }
  close() {
    this.closed = true;
  }
  frame(type: string, data: unknown, lastEventId = "1") {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
}

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  FakeSource.opened.length = 0;
  vi.unstubAllGlobals();
});

async function setup() {
  hooks.order.length = 0;
  hooks.effects.length = 0;
  hooks.readSession.mockReset();
  hooks.readHistory.mockReset();
  hooks.readHistory.mockResolvedValue({
    status: "ok",
    data: {
      epoch: "epoch",
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      entries: [],
    },
  });
  vi.stubGlobal("EventSource", FakeSource);
  const rendered = RenderStream();
  expect(hooks.order).toEqual(["state", "effect", "store", "memo"]);
  stop = hooks.effects[0]?.();
  const source = FakeSource.opened[0];
  if (source === undefined) throw new Error("Missing stream");
  return { ...rendered, source, view: currentView };
}

function RenderStream() {
  return useSessionStream("org", initial);
}

function currentView(): LiveView {
  const view = hooks.snapshot();
  if (view === undefined) throw new Error("Missing stream view");
  return view;
}

describe("session stream view and event order", () => {
  it("keeps startup replay quiet, projects gaps and ignores stale state frames", async () => {
    const { source, view } = await setup();
    expect(source.url).toContain("?organization=org&after=1");
    source.dispatchEvent(new Event("open"));
    source.frame("gap", { reason: "behind" });
    expect(view().missedUpdates).toBe(false);
    source.frame("gap", { reason: "daemon_disconnected" });
    expect(view().missedUpdates).toBe(true);
    source.frame("state", { state: "idle", stateReason: null, generation: 1, turn: 1 }, "1");
    expect(view().snapshot?.session.state).toBe("starting");
    source.frame("state", { state: "idle", stateReason: null, generation: 1, turn: 1 }, "2");
    expect(view().snapshot?.hubSeq).toBe(2);
    expect(view().announcement).toBe("The agent's turn ended.");
    await Promise.resolve();
    expect(view().boundaries).toMatchObject([
      { label: "Some live updates were missed. Reloaded." },
    ]);
  });

  it("keeps newer daemon presence when a snapshot returns and clears a missing session", async () => {
    const { source, view, refresh } = await setup();
    const pending = Promise.withResolvers<unknown>();
    hooks.readSession.mockReturnValueOnce(pending.promise);
    const refreshed = refresh();
    source.frame("connection", { daemon: "offline" });
    pending.resolve({ status: "ok", data: { ...initial, hubSeq: 3 } });
    expect(await refreshed).toBe(true);
    expect(view().snapshot?.session.daemon.connection).toBe("offline");
    expect(view().history).toBe("daemon_offline");
    hooks.readSession.mockResolvedValueOnce({
      status: "ok",
      data: { outcome: "refused", code: "not_found" },
    });
    expect(await refresh()).toBe(false);
    expect(view().snapshot).toBeNull();
    expect(source.closed).toBe(true);
  });
});

function agentFrame(source: FakeSource, seq: number, text: string) {
  const item = { kind: "assistant", seq, text, truncated: false, at: "2026-11-20T00:00:00Z" };
  source.frame("agent", item, `1:${seq}:epoch`);
}

function historyOf(texts: readonly string[]) {
  const entries = texts.map((text, index) => ({
    kind: "assistant" as const,
    seq: index + 1,
    seqStart: index + 1,
    seqEnd: index + 1,
    text,
    truncated: false,
    at: "2026-11-20T00:00:00Z",
  }));
  return {
    status: "ok",
    data: {
      epoch: "epoch",
      startCursor: entries.length === 0 ? null : { epoch: "epoch", seq: 1 },
      endCursor: entries.length === 0 ? null : { epoch: "epoch", seq: entries.length },
      hasOlder: false,
      entries,
    },
  };
}

describe("first history read", () => {
  it("waits for the stream to open, so an item emitted before it is read from history", async () => {
    // The Hub only keeps agent items for a session while the stream is subscribed.
    const timeline: string[] = [];
    const { source, view } = await setup();
    hooks.readHistory.mockImplementation(async () => historyOf(timeline));
    timeline.push("emitted before the stream opened");
    expect(hooks.readHistory).not.toHaveBeenCalled();
    expect(view().history).toBe("loading");

    source.dispatchEvent(new Event("open"));
    await vi.waitFor(() => expect(view().history).toBe("ready"));
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
    expect(view().agent.rows.map(({ item }) => item.kind === "assistant" && item.text)).toEqual([
      "emitted before the stream opened",
    ]);

    timeline.push("emitted after the stream opened");
    agentFrame(source, 2, "emitted after the stream opened");
    expect(view().agent.rows).toHaveLength(2);
  });

  it("shows a live item once when the history read already includes it", async () => {
    const { source, view } = await setup();
    const pending = Promise.withResolvers<unknown>();
    hooks.readHistory.mockReturnValueOnce(pending.promise);
    source.dispatchEvent(new Event("open"));
    agentFrame(source, 2, "second");
    expect(view().agent.rows).toHaveLength(1);
    pending.resolve(historyOf(["first", "second"]));
    await vi.waitFor(() => expect(view().history).toBe("ready"));
    expect(view().agent.rows.map(({ item }) => item.kind === "assistant" && item.text)).toEqual([
      "first",
      "second",
    ]);
  });

  it("keeps a snapshot refresh from reading history before the stream opens", async () => {
    const timeline: string[] = [];
    const { source, view, refresh } = await setup();
    hooks.readHistory.mockImplementation(async () => historyOf(timeline));
    hooks.readSession.mockResolvedValueOnce({
      status: "ok",
      data: { ...initial, hubSeq: 2, session: { ...initial.session, state: "idle" } },
    });
    expect(await refresh()).toBe(true);
    expect(view().snapshot?.session.state).toBe("idle");
    timeline.push("emitted before the stream opened");
    expect(hooks.readHistory).not.toHaveBeenCalled();

    source.dispatchEvent(new Event("open"));
    await vi.waitFor(() => expect(view().history).toBe("ready"));
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
    expect(view().agent.rows).toHaveLength(1);
  });

  it("reads history once when a new agent replaces the first before the stream opens", async () => {
    vi.useFakeTimers();
    const { view, refresh } = await setup();
    hooks.readSession.mockResolvedValueOnce({
      status: "ok",
      data: { ...initial, hubSeq: 2, session: { ...initial.session, generation: 2 } },
    });
    expect(await refresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    const retry = FakeSource.opened[1];
    expect(retry?.url).toContain("after=2");
    expect(hooks.readHistory).not.toHaveBeenCalled();

    retry?.dispatchEvent(new Event("open"));
    retry?.frame("gap", { reason: "behind" });
    await vi.advanceTimersByTimeAsync(0);
    expect(view().history).toBe("ready");
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
    expect(view().missedUpdates).toBe(false);
    expect(view().boundaries.map(({ label }) => label)).toEqual(["New agent started."]);
  });

  it("reads history once however many times the stream opens", async () => {
    const { source, view } = await setup();
    source.dispatchEvent(new Event("open"));
    source.dispatchEvent(new Event("open"));
    await vi.waitFor(() => expect(view().history).toBe("ready"));
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
  });

  it("still loads history when the first stream fails before it opens", async () => {
    const { source, view } = await setup();
    expect(hooks.readHistory).not.toHaveBeenCalled();
    source.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(view().history).toBe("ready"));
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
    expect(view().reconnecting).toBe(true);
  });

  it("gives up on a stream that neither opens nor fails and resumes from the history cursor", async () => {
    vi.useFakeTimers();
    const { source, view } = await setup();
    hooks.readHistory.mockResolvedValue(historyOf(["first"]));
    await vi.advanceTimersByTimeAsync(7999);
    expect(hooks.readHistory).not.toHaveBeenCalled();
    expect(source.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(source.closed).toBe(true);
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
    expect(view().history).toBe("ready");
    expect(view().reconnecting).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    const retry = FakeSource.opened[1];
    expect(retry?.url).toContain("after=1%3A1%3Aepoch");
    retry?.frame("gap", { reason: "behind" });
    expect(view().missedUpdates).toBe(true);
  });

  it("does not time out a stream that opened in time", async () => {
    vi.useFakeTimers();
    const { source } = await setup();
    await vi.advanceTimersByTimeAsync(7999);
    source.dispatchEvent(new Event("open"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source.closed).toBe(false);
    expect(FakeSource.opened).toHaveLength(1);
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
  });

  it("does not read history or reconnect after the page unmounts before the deadline", async () => {
    vi.useFakeTimers();
    const { source } = await setup();
    await vi.advanceTimersByTimeAsync(5000);
    stop?.();
    stop = undefined;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source.closed).toBe(true);
    expect(FakeSource.opened).toHaveLength(1);
    expect(hooks.readHistory).not.toHaveBeenCalled();
  });

  it("starts a fresh deadline on remount and ignores the one from the earlier mount", async () => {
    vi.useFakeTimers();
    const { source: first } = await setup();
    await vi.advanceTimersByTimeAsync(5000);
    stop?.();
    stop = hooks.effects[0]?.();
    const second = FakeSource.opened[1];
    expect(first.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(7999);
    expect(second?.closed).toBe(false);
    expect(hooks.readHistory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(second?.closed).toBe(true);
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
  });

  it("drops the deadline of a stream the server shuts down before it opens", async () => {
    vi.useFakeTimers();
    const { source } = await setup();
    source.frame("shutdown", { reconnectMs: 2000 });
    expect(source.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    const retry = FakeSource.opened[1];
    expect(retry).toBeDefined();
    // The first stream's deadline would have fired by now, and the retry's has not.
    await vi.advanceTimersByTimeAsync(7999);
    expect(retry?.closed).toBe(false);
    expect(hooks.readHistory).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(retry?.closed).toBe(true);
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);
  });

  it("stops the deadline and reads nothing when sign-in expires before the stream opens", async () => {
    vi.useFakeTimers();
    const { source, view } = await setup();
    source.frame("error", { code: "reauth" });
    expect(view().snapshot).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSource.opened).toHaveLength(1);
    expect(hooks.readHistory).not.toHaveBeenCalled();
  });

  it("recovers from a behind gap after a timeout whose history had no cursor", async () => {
    vi.useFakeTimers();
    const { view } = await setup();
    await vi.advanceTimersByTimeAsync(8000);
    expect(view().history).toBe("ready");
    expect(hooks.readHistory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    const retry = FakeSource.opened[1];
    expect(retry?.url).toMatch(/after=1$/u);
    retry?.dispatchEvent(new Event("open"));
    retry?.frame("gap", { reason: "behind" });
    expect(view().missedUpdates).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.readHistory).toHaveBeenCalledTimes(2);
  });
});
