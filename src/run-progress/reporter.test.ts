import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import { afterEach, describe, it, vi } from "vitest";
import { createDaemonDispatchLifecycle } from "../daemons/lifecycle.js";
import { unlimitedEntitlementsFor } from "../entitlements/test-utils.js";
import {
  createActiveProjectConfiguration,
  TEST_DAEMON_SLUG,
} from "../test-utils/project-configuration.js";
import type { TriggerProvider } from "../triggers/index.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import { createTimelinePostgresHarness } from "../db/test-utils/run-timeline-postgres.js";
import { createPostgresTestRuntime } from "../db/test-utils/runtime.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import type { AcceptedTriggerRunRecord, Database } from "../db/types.js";
import { RunTimelineBus } from "../run-timeline/bus.js";
import type { AdmitProgressWriteInput, RunTimelineEvent } from "../run-timeline/store.js";
import { ProgressReporter } from "./index.js";
import { CredentialBackoff } from "./backoff.js";
import { GitHubProgressProvider } from "./github.js";
import { readRunProgressSettings } from "./settings.js";
import { LateWriteObservers, MessageWriter } from "./writer.js";
import type { ProgressCall, ProgressClock, ProgressProvider, StoredRef } from "./types.js";

const ORGANIZATION = "org-progress";
const REFERENCE = {
  credential: { kind: "linear-organization", linearOrganizationId: "fake" },
  commentId: "comment",
} satisfies StoredRef;

function trackDatabaseWork() {
  const pending = new Set<Promise<unknown>>();
  function track(database: Database): Database {
    return new Proxy(database, {
      get(target, key) {
        const method: unknown = Reflect.get(target, key);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          const work = Promise.resolve(Reflect.apply(method, target, args));
          pending.add(work);
          return work.finally(() => pending.delete(work));
        };
      },
    });
  }
  async function drain(): Promise<void> {
    // Follow work started by query continuations without waiting for the held provider.
    await nextTurn();
    while (pending.size > 0) {
      await Promise.allSettled(pending);
      await nextTurn();
    }
  }
  return { track, drain };
}

class FakeClock implements ProgressClock {
  private readonly epoch = Date.now();
  private elapsed = 0;
  private readonly timers = new Map<() => void, number>();

  constructor(
    private readonly drain = async () => {
      for (let turn = 0; turn < 4; turn += 1) await nextTurn();
    },
  ) {}

  now = () => this.epoch + this.elapsed;
  monotonic = () => this.elapsed;
  date = () => new Date(this.now());

  timer(callback: () => void, ms: number): () => void {
    this.timers.set(callback, this.elapsed + ms);
    return () => {
      this.timers.delete(callback);
    };
  }

  async advanceTo(target: number): Promise<void> {
    assert.ok(target >= this.elapsed);
    while (true) {
      await this.drain();
      const next = [...this.timers].sort((left, right) => left[1] - right[1])[0];
      if (next !== undefined && next[1] <= target) {
        this.elapsed = next[1];
        this.timers.delete(next[0]);
        next[0]();
      } else if (this.elapsed === target) {
        return;
      } else {
        this.elapsed = target;
      }
    }
  }
}

class FakeProvider implements ProgressProvider {
  readonly name = "linear";
  readonly maxBodyChars = 4000;
  readonly requests: { action: "create" | "edit"; body: string; time: number; ref: StoredRef }[] =
    [];
  readonly visible = new Map<string, string>();
  destination: ProgressProvider["destination"] = () => REFERENCE;
  authorize: ProgressProvider["authorize"] = async () => "ok";
  secrets: ProgressProvider["secrets"] = async () => [];
  onWrite: (
    request: FakeProvider["requests"][number],
    land: () => ProgressCall,
    signal: AbortSignal,
  ) => ProgressCall | Promise<ProgressCall> = (_request, land) => land();

  constructor(private readonly clock: FakeClock) {}

  create = (ref: StoredRef, body: string, signal: AbortSignal) =>
    this.send("create", ref, body, signal);
  edit = (ref: StoredRef, body: string, signal: AbortSignal) =>
    this.send("edit", ref, body, signal);

  private async send(
    action: "create" | "edit",
    ref: StoredRef,
    body: string,
    signal: AbortSignal,
  ): Promise<ProgressCall> {
    const request = { action, body, time: this.clock.monotonic(), ref };
    this.requests.push(request);
    return this.onWrite(
      request,
      () => {
        const id = ref["commentId"];
        assert.ok(typeof id === "string");
        this.visible.set(id, body);
        return { status: "ok", ref };
      },
      signal,
    );
  }
}

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
  vi.restoreAllMocks();
});

async function embedded() {
  const root = await mkdtemp(join(tmpdir(), "hub-progress-test-"));
  const { runtime, locks } = await embeddedDatabaseRuntime(join(root, "database"));
  cleanup.push(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.migrate();
  await runtime.query(
    "insert into organization (id, name, slug) values ($1, 'Progress', 'progress')",
    [ORGANIZATION],
  );
  return createDatabase(runtime, locks);
}

async function createRun(database: Database, clock: FakeClock) {
  const project = await database.createProject({
    organizationId: ORGANIZATION,
    name: "Progress",
    slug: randomUUID(),
    createdByUserId: null,
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: {},
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: "progress",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId: ORGANIZATION,
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: clock.date(),
  });
  assert.equal(receipt.status, "accepted");
  return (
    await database.createAcceptedTriggerRun({
      organizationId: ORGANIZATION,
      projectId: project.id,
      configurationRevisionId: revision.id,
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      configuredTriggerName: "fake",
      prompt: "",
      inputs: {},
      triggerContext: {},
      outputContext: {},
      stepIds: [],
      createdAt: clock.date(),
      deadlineAt: new Date(clock.now() + 3600_000),
    })
  ).run;
}

/**
 * The in-process database runs one query at a time, in order, so a query of our own returns after
 * those already queued. Repeating it until no new call starts follows their continuations without
 * waiting on anything a test holds back, however slow the machine is.
 */
function trackedDatabase(inProcess: Database) {
  const runtime = testDatabaseRuntime(inProcess);
  let calls = 0;
  const database = new Proxy(inProcess, {
    get(target, key) {
      const method: unknown = Reflect.get(target, key);
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        calls += 1;
        return Reflect.apply(method, target, args) as unknown;
      };
    },
  });
  async function drain(): Promise<void> {
    for (let quiet = 0; quiet < 4; quiet += 1) {
      const before = calls;
      await nextTurn();
      await runtime.query("select 1");
      if (calls !== before) quiet = -1;
    }
  }
  return { database, drain };
}

async function fixture(database?: Database, drain?: () => Promise<void>) {
  let inProcess: Database | undefined;
  if (database === undefined) {
    inProcess = await createTestDatabase({ organizationIds: [ORGANIZATION] });
    const tracked = trackedDatabase(inProcess);
    database = tracked.database;
    drain ??= tracked.drain;
  }
  const clock = new FakeClock(drain);
  const store = database;
  const bus = new RunTimelineBus();
  const provider = new FakeProvider(clock);
  const failures: string[] = [];
  const start = (
    maxEdits = 120,
    localBus = bus,
    localStore = store,
    lateWrites?: LateWriteObservers,
  ) => {
    const reporter = new ProgressReporter({
      database: localStore,
      bus: localBus,
      lateWrites,
      providers: [provider],
      clock,
      random: () => 0.5,
      settings: { minEditSeconds: 20, maxEdits, retentionDays: 30 },
      reportFailure: (code) => failures.push(code),
    });
    cleanup.push(() => reporter.stop());
    reporter.start();
    return reporter;
  };

  const writer = (backoff = new CredentialBackoff(() => 0.5)) =>
    new MessageWriter({
      database: store,
      clock,
      settings: { minEditSeconds: 20, maxEdits: 120, retentionDays: 30 },
      signal: new AbortController().signal,
      backoff,
      report: (code) => failures.push(code),
    });

  async function event(
    run: AcceptedTriggerRunRecord,
    kind: RunTimelineEvent["kind"] = "run_started",
    index = 0,
  ) {
    const result = await store.appendRunTimelineEvent({
      organizationId: ORGANIZATION,
      triggerRunId: run.id,
      kind,
      at: clock.date(),
      origin: "captured",
      data:
        kind === "tool_finished"
          ? { callId: String(index), category: "command", status: "completed" }
          : {},
      maxEvents: 500,
    });
    assert.ok(result !== undefined && "seq" in result);
    bus.publish(run.id, result.seq);
  }

  async function seed({
    started = true,
    state = "pending",
    reference = REFERENCE,
    providerName = "linear",
  }: {
    started?: boolean;
    reference?: StoredRef;
    state?: "pending" | "creating" | "active" | "finished";
    providerName?: ProgressProvider["name"];
  } = {}) {
    const run = await createRun(store, clock);
    const scope = { triggerRunId: run.id, organizationId: ORGANIZATION };
    const read = () => store.findRunProgressMessage(ORGANIZATION, run.id);
    const acquire = (owner: string) =>
      store.acquireRunProgressLease({ ...scope, now: clock.date(), owner });
    const update = (
      owner: string,
      version: number,
      patch: Parameters<Database["updateRunProgressMessage"]>[0]["patch"],
      releaseLease = true,
    ) =>
      store.updateRunProgressMessage({
        ...scope,
        now: clock.date(),
        owner,
        version,
        patch,
        releaseLease,
      });
    const compensate = (notBefore?: Date) =>
      store.requestCompensation(ORGANIZATION, run.id, notBefore);
    const finish = async () => {
      await store.succeedTriggerRun(run.id);
      // The database stamps its own time; the reporter's age limits run on the fake clock.
      if (inProcess !== undefined)
        await testDatabaseRuntime(inProcess).query(
          "update trigger_runs set completed_at = $2 where id = $1",
          [run.id, clock.date()],
        );
      bus.publish(run.id, 1000);
    };
    assert.ok(
      await store.insertRunProgressMessageIfAbsent({
        ...scope,
        provider: providerName,
        now: clock.date(),
      }),
    );
    if (started) await event(run);
    if (state !== "pending") {
      const lease = await acquire("seed");
      assert.ok(lease);
      assert.ok(
        await update(
          "seed",
          lease.version,
          { state, externalRef: reference },
          state !== "creating",
        ),
      );
    }
    return { run, scope, read, acquire, update, compensate, finish };
  }
  return { clock, bus, store, provider, failures, start, event, seed, writer };
}

function holdProgressRelease(store: Database, runId: string) {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const update = store.updateRunProgressMessage.bind(store);
  vi.spyOn(store, "updateRunProgressMessage").mockImplementation(async (input) => {
    if (input.triggerRunId === runId && input.releaseLease) {
      reached.resolve();
      await held.promise;
    }
    return update(input);
  });
  return {
    unblock: held.resolve,
    waitFor: (writing: Promise<unknown>) =>
      Promise.race([
        reached.promise,
        writing.then(() => assert.fail("Writer finished without reaching the held update")),
      ]),
  };
}

type SeededProgress = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["seed"]>>;

async function writeWithHeldCredentialSlot(
  f: Awaited<ReturnType<typeof fixture>>,
  seeded: SeededProgress,
  provider: ProgressProvider,
) {
  const backoff = new CredentialBackoff(() => 0.5);
  const released = vi.fn<() => void>();
  const admit = backoff.admit.bind(backoff);
  vi.spyOn(backoff, "admit").mockImplementation((...args) => {
    const admission = admit(...args);
    if (!("release" in admission)) return admission;
    return { release: released.mockImplementation(admission.release) };
  });
  const blocked = holdProgressRelease(f.store, seeded.run.id);
  const writing = f.writer(backoff).write(seeded.scope, provider);
  try {
    await blocked.waitFor(writing);
    assert.equal(
      released.mock.calls.length,
      0,
      "Credential slot released before the update settled",
    );
  } finally {
    blocked.unblock();
    await writing;
  }
  assert.equal(released.mock.calls.length, 1);
  return (await writing).row;
}

interface AuthorizationSlotCase {
  name: string;
  authorize: ProgressProvider["authorize"];
  secrets?: readonly string[];
  failure: string;
}

describe("run progress reporter", () => {
  it("posts one stopped update without a failure or a routine duplicate edit", async () => {
    const f = await fixture();
    const seeded = await f.seed();
    f.start();
    await f.clock.advanceTo(0);
    await f.store.cancelTriggerRun({ organizationId: ORGANIZATION, triggerRunId: seeded.run.id });
    f.bus.publish(seeded.run.id, 1000);
    await f.clock.advanceTo(180_000);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create", "edit"],
    );
    assert.match(f.provider.requests[1]!.body, /stopped by a person/u);
    assert.doesNotMatch(f.provider.requests[1]!.body, /Failed|run_failed/u);
    assert.deepEqual(f.failures, []);
  });

  it("coalesces 50 events, skips an identical body, caps regular edits and bypasses pacing for final", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start(1);
    await f.clock.advanceTo(0);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
    await f.clock.advanceTo(1000);
    for (let index = 0; index < 50; index += 1) await f.event(run.run, "tool_finished", index);
    await f.clock.advanceTo(19_999);
    assert.equal(f.provider.requests.length, 1);
    await f.clock.advanceTo(20_000);
    assert.equal(f.provider.requests.length, 2);
    assert.match(f.provider.requests[1]!.body, /50 commands/u);
    f.bus.publish(run.run.id, 51);
    await f.clock.advanceTo(40_000);
    assert.equal(f.provider.requests.length, 2);
    await run.finish();
    await f.clock.advanceTo(40_000);
    assert.match(f.provider.requests[2]!.body, /Succeeded/u);
    await f.clock.advanceTo(160_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 20_000, 40_000, 160_000],
    );
    assert.equal(f.provider.requests[2]!.body, f.provider.requests[3]!.body);
    assert.deepEqual(f.failures, []);
  });

  it("skips an identical body below the edit cap", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start();
    await f.clock.advanceTo(0);
    f.bus.publish(run.run.id, 1);
    await f.clock.advanceTo(20_000);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
    assert.equal((await run.read())?.editCount, 0);
  });

  it("creates once with final content when a run ends before it starts", async () => {
    const f = await fixture();
    const run = await f.seed({ started: false });
    await run.finish();
    f.start();
    await f.clock.advanceTo(180_000);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
    assert.match(f.provider.requests[0]!.body, /Succeeded/u);
    assert.equal((await run.read())?.state, "finished");
  });

  it("creates once across two reporters and serializes a running edit before their final edit", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start();
    f.start();
    await f.clock.advanceTo(0);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
    const blocked = Promise.withResolvers<void>();
    f.provider.onWrite = async (request, land) => {
      if (request.action === "edit" && request.body.includes("Running")) await blocked.promise;
      return land();
    };
    await f.clock.advanceTo(2_000);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(20_000);
    assert.equal(f.provider.requests.length, 2);
    await run.finish();
    await f.clock.advanceTo(24_000);
    assert.equal(f.provider.requests.length, 2);
    blocked.resolve();
    await f.clock.advanceTo(25_000);
    assert.equal(f.provider.requests.length, 3);
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
  });

  it("waits two seconds after the last regular timeout and sends an extra final edit", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start();
    await f.clock.advanceTo(0);
    f.provider.onWrite = (request, land) =>
      request.action === "edit" && request.body.includes("Running")
        ? new Promise(() => {})
        : land();
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(20_000);
    await run.finish();
    await f.clock.advanceTo(31_999);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 20_000],
    );
    await f.clock.advanceTo(34_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 20_000, 32_000, 34_000],
    );
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
    await f.clock.advanceTo(152_000);
    assert.equal(f.provider.requests.at(-1)?.time, 152_000);
  });

  it("resolves an expired creating lease without restart and stops retrying an uncertain create", async () => {
    const f = await fixture();
    f.start();
    const expired = await f.seed({ state: "creating" });
    const uncertain = await f.seed();
    f.provider.onWrite = () => new Promise(() => {});
    await f.clock.advanceTo(10_000);
    assert.equal((await uncertain.read())?.state, "abandoned");
    assert.equal((await uncertain.read())?.compensationRequestedGen, 1);
    assert.equal((await expired.read())?.state, "creating");
    await f.clock.advanceTo(180_000);
    assert.equal((await expired.read())?.state, "abandoned");
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
  });

  it("retries only a create explicitly rejected before creation", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.provider.onWrite = (_request, land) =>
      f.provider.requests.length === 1
        ? { status: "retry", notCreated: true, afterMs: 55_000 }
        : land();
    f.start();
    await f.clock.advanceTo(54_999);
    assert.equal((await run.read())?.state, "pending");
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0],
    );
    await f.clock.advanceTo(55_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 55_000],
    );
    assert.equal((await run.read())?.state, "active");
  });

  it.each([
    ["absent destination", "unavailable", "no_destination"],
    ["locked thread", "unavailable", "locked_thread"],
    ["public repository", "refused", "public_repository"],
    ["credential rejected", "unavailable", "credential_rejected"],
    ["reauthorization required", "unavailable", "reauthorize"],
    ["deleted message", "gone", "gone"],
  ] as const)("stops after %s without recreating", async (reason, state, code) => {
    const f = await fixture();
    const run = await f.seed();
    if (reason === "absent destination") f.provider.destination = () => undefined;
    if (
      reason === "locked thread" ||
      reason === "credential rejected" ||
      reason === "reauthorization required"
    )
      f.provider.authorize = async () => ({ unavailable: code });
    if (reason === "public repository") f.provider.authorize = async () => ({ refused: code });
    f.start();
    await f.clock.advanceTo(0);
    if (reason === "deleted message") {
      f.provider.onWrite = () => ({ status: "gone" });
      await f.event(run.run, "tool_finished");
      await f.clock.advanceTo(20_000);
    }
    await run.finish();
    await f.clock.advanceTo(180_000);
    assert.equal((await run.read())?.state, state);
    assert.equal((await run.read())?.failure, code);
    assert.equal(f.provider.requests.length, reason === "deleted message" ? 2 : 0);
    assert.deepEqual(f.failures, [code]);
  });

  it("persists the reauthorization diagnosis from a final edit", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    f.provider.onWrite = () => ({ status: "unavailable", code: "reauthorize" });
    await run.finish();
    f.start();
    await f.clock.advanceTo(0);
    assert.equal((await run.read())?.state, "unavailable");
    assert.equal((await run.read())?.failure, "reauthorize");
    assert.equal(f.provider.requests.length, 1);
    assert.deepEqual(f.failures, ["reauthorize"]);
  });

  it("keeps shutdown synchronous with an in-flight provider and stops all later sends", async () => {
    const f = await fixture();
    const run = await f.seed();
    let signal: AbortSignal | undefined;
    f.provider.onWrite = (_request, _land, abort) => {
      signal = abort;
      return new Promise(() => {});
    };
    const reporter = f.start();
    await f.clock.advanceTo(0);
    assert.equal(signal?.aborted, false);
    reporter.stop();
    assert.equal(signal?.aborted, true);
    await run.finish();
    await f.clock.advanceTo(300_000);
    assert.equal(f.provider.requests.length, 1);
  });
});

function pausedSend(f: Awaited<ReturnType<typeof fixture>>) {
  const resume = Promise.withResolvers<void>();
  const send = f.provider.onWrite;
  f.provider.onWrite = async (request, land, signal) => {
    if (request.body !== "stale") return send(request, land, signal);
    await resume.promise;
    return land();
  };
  const pending = f.provider.edit(REFERENCE, "stale", new AbortController().signal);
  return async () => {
    resume.resolve();
    await pending;
  };
}

describe("progress repair across writers", () => {
  it.each(["memory", "embedded Postgres"] as const)(
    "preserves the exact newer-generation interleaving in %s",
    async (backend) => {
      const f = await fixture(backend === "memory" ? undefined : await embedded());
      const run = await f.seed({ state: "active" });
      const old = await run.acquire("old");
      assert.ok(old);
      const staleLands = pausedSend(f);
      await f.clock.advanceTo(60_000);
      await run.finish();
      const final = await run.acquire("final");
      assert.ok(final);
      assert.ok(await run.update("final", final.version, { state: "finished" }));
      assert.equal(await run.compensate(), 1);

      const casStarted = Promise.withResolvers<void>();
      const finishCas = Promise.withResolvers<void>();
      const update = f.store.updateRunProgressMessage.bind(f.store);
      const original = vi
        .spyOn(f.store, "updateRunProgressMessage")
        .mockImplementation(async (input) => {
          if (input.owner !== "old" && input.patch.lastRenderedHash !== undefined) {
            casStarted.resolve();
            await finishCas.promise;
          }
          return update(input);
        });

      const compensator = f.start();
      await f.clock.advanceTo(60_000);
      await casStarted.promise;
      assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
      assert.equal((await run.read())?.compensationRequestedGen, 1);
      await staleLands();
      assert.equal(f.provider.visible.get("comment"), "stale");
      assert.equal(await run.update("old", old.version, {}), undefined);
      assert.equal(await run.compensate(), 2);
      finishCas.resolve();
      await f.clock.advanceTo(60_000);
      const row = await run.read();
      assert.equal(row?.compensationRequestedGen, 2);
      assert.equal(row?.compensationDoneGen, 1);
      assert.equal(f.provider.visible.get("comment"), "stale");

      compensator.stop();
      original.mockRestore();
      f.start();
      await f.clock.advanceTo(60_000);
      assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
      assert.equal((await run.read())?.compensationDoneGen, 2);

      await f.store.completeCompensation(ORGANIZATION, run.run.id, 1);
      assert.equal((await run.read())?.compensationDoneGen, 2);
      const generations = await Promise.all([run.compensate(), run.compensate()]);
      assert.deepEqual(
        generations.toSorted((first, second) => first! - second!),
        [3, 4],
      );
      assert.equal((await run.read())?.compensationRequestedGen, 4);
    },
  );

  it("uses a failed compare-and-set to repair a stale landing within 55 seconds", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    const originalUpdate = f.store.updateRunProgressMessage.bind(f.store);
    const oldCommit = Promise.withResolvers<void>();
    const staleSend = Promise.withResolvers<void>();
    let staleLands: (() => ProgressCall) | undefined;
    let oldOwner: string | undefined;
    let compareAndSetFailed = false;
    f.provider.onWrite = (request, land) => {
      if (!request.body.includes("Running")) return land();
      staleLands = land;
      return staleSend.promise.then(() => ({ status: "ok" }));
    };
    vi.spyOn(f.store, "updateRunProgressMessage").mockImplementation(async (input) => {
      if (input.owner === oldOwner && input.patch.repeatFinal === true) {
        await oldCommit.promise;
        const result = await originalUpdate(input);
        compareAndSetFailed = result === undefined;
        return result;
      }
      return originalUpdate(input);
    });
    f.start();
    await f.clock.advanceTo(0);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(0);
    oldOwner = (await run.read())?.leaseOwner ?? undefined;
    assert.ok(oldOwner);
    assert.ok(staleLands);
    await f.clock.advanceTo(60_000);
    await run.finish();
    f.start(120, new RunTimelineBus());
    await f.clock.advanceTo(62_000);
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
    await f.clock.advanceTo(63_000);
    staleLands();
    staleSend.resolve();
    oldCommit.resolve();
    await f.clock.advanceTo(63_000);
    assert.equal(compareAndSetFailed, true);
    assert.match(f.provider.visible.get("comment") ?? "", /Running/u);
    const generation = (await run.read())!.compensationRequestedGen;
    assert.ok(generation >= 2);
    await f.clock.advanceTo(118_000);
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
    assert.equal((await run.read())?.compensationDoneGen, generation);
  });

  it("repairs an expired edit lease within 115 seconds from the landing", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    assert.ok(await run.acquire("crashed"));
    f.provider.visible.set("comment", "stale");
    await f.event(run.run, "tool_finished", 1);
    const delay = (ms: number) => new Promise<void>((resolve) => f.clock.timer(resolve, ms));
    f.provider.authorize = async () => {
      await delay(9_000);
      return "ok";
    };
    f.provider.secrets = async () => {
      await delay(9_000);
      return [];
    };
    f.provider.onWrite = async (_request, land) => {
      await delay(6_900);
      return land();
    };
    await f.clock.advanceTo(59_999);
    f.start();
    await f.clock.advanceTo(114_898);
    assert.equal(f.provider.visible.get("comment"), "stale");
    await f.clock.advanceTo(114_899);
    assert.match(f.provider.visible.get("comment") ?? "", /1 command/u);
    assert.equal((await run.read())?.compensationDoneGen, 1);
    assert.equal((await run.read())?.leaseOwner, null);
  });

  it.each(["settle", "rate limited", "after settle"] as const)(
    "exercises the 63-second stall trace with %s",
    async (mode) => {
      const f = await fixture();
      const { run, staleLands } = await finishDuringStall(f);

      if (mode === "after settle") {
        await f.clock.advanceTo(183_000);
        assert.equal(f.provider.requests.at(-1)?.time, 182_000);
        await staleLands();
        await f.clock.advanceTo(1_000_000);
        assert.equal(f.provider.visible.get("comment"), "stale");
        return;
      }

      const rateLimited = mode === "rate limited";
      const operationStarts: number[] = [];
      const delay = (ms: number) => new Promise<void>((resolve) => f.clock.timer(resolve, ms));
      if (rateLimited) {
        f.provider.authorize = async () => {
          operationStarts.push(f.clock.monotonic());
          await delay(9_000);
          return "ok";
        };
        f.provider.secrets = async () => {
          await delay(9_000);
          return [];
        };
      }
      f.provider.onWrite = async (request, land) => {
        await delay(2_000);
        if (rateLimited && request.time === 200_000) {
          return { status: "retry", afterMs: 1_000_000, notCreated: false };
        }
        return land();
      };
      const staleTime = 63_000;
      await f.clock.advanceTo(staleTime);
      await staleLands();
      await f.clock.advanceTo(181_999);
      assert.equal(f.provider.visible.get("comment"), "stale");
      assert.equal((await run.read())?.leaseOwner, null);

      if (rateLimited) {
        await f.clock.advanceTo(202_000);
        assert.deepEqual(operationStarts, [182_000]);
        assert.equal(f.provider.requests.at(-1)?.time, 200_000);
        assert.equal((await run.read())?.retryAt?.getTime(), f.clock.now() + 900_000);
      }

      await expectStallTraceRepair(f, { rateLimited, operationStarts, staleTime });
      assert.equal((await run.read())?.settleAt, null);
    },
  );

  it("does not send after a replacement writer took ownership between authorization and recheck", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    const rereading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let block = false;
    const read = f.store.findRunProgressMessage.bind(f.store);
    vi.spyOn(f.store, "findRunProgressMessage").mockImplementation(async (...args) => {
      if (block) {
        block = false;
        rereading.resolve();
        await resume.promise;
      }
      return read(...args);
    });
    f.provider.secrets = async () => {
      block = true;
      return [];
    };
    f.start();
    await f.clock.advanceTo(0);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(0);
    await rereading.promise;
    await f.clock.advanceTo(25_000);
    assert.equal(f.provider.requests.length, 0);
    f.provider.secrets = async () => [];
    await run.finish();
    f.start();
    await f.clock.advanceTo(60_000);
    resume.resolve();
    await f.clock.advanceTo(65_000);
    assert.ok(f.provider.requests.length >= 1);
    assert.ok(f.provider.requests.every(({ body }) => body.includes("Succeeded")));
  });
});

async function finishDuringStall(f: Awaited<ReturnType<typeof fixture>>) {
  const run = await f.seed({ state: "active" });
  assert.ok(await run.acquire("crashed"));
  const staleLands = pausedSend(f);
  f.start();
  await f.clock.advanceTo(60_000);
  assert.equal((await run.read())?.compensationDoneGen, 1);
  await f.clock.advanceTo(62_000);
  await run.finish();
  await f.clock.advanceTo(62_000);
  assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
  assert.equal((await run.read())?.compensationRequestedGen, 2);
  return { run, staleLands };
}

async function expectStallTraceRepair(
  f: Awaited<ReturnType<typeof fixture>>,
  {
    rateLimited,
    operationStarts,
    staleTime,
  }: {
    rateLimited: boolean;
    operationStarts: number[];
    staleTime: number;
  },
): Promise<void> {
  const repairSendAt = rateLimited ? 1_120_000 : 182_000;
  await f.clock.advanceTo(repairSendAt);
  assert.equal(f.provider.requests.at(-1)?.time, repairSendAt);
  await f.clock.advanceTo(repairSendAt + 1_999);
  assert.equal(f.provider.visible.get("comment"), "stale");
  const landedAt = repairSendAt + 2_000;
  await f.clock.advanceTo(landedAt);
  assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
  if (rateLimited) {
    assert.deepEqual(operationStarts, [182_000, 1_102_000]);
    assert.equal(landedAt - staleTime, 1_059_000);
    assert.ok(landedAt - staleTime <= 1_070_000);
  } else {
    assert.ok(landedAt - staleTime <= 145_000);
  }
}

describe("reporter lifecycle integration", () => {
  it.each(["throws", "rejects", "hangs", "500"] as const)(
    "keeps the engine result, a single terminal notification and reactions when the provider %s",
    async (failure) => {
      const f = await fixture();
      const { project, revision } = await createActiveProjectConfiguration(
        f.store,
        {
          environments: [
            { name: "runner", kind: "daemon", daemon: TEST_DAEMON_SLUG, cwd: "/workspace" },
          ],
          triggers: [
            {
              name: "progress",
              on: "linear.issue_assigned",
              max_runtime: "1h",
              filters: { from_users: ["trusted-author"] },
              progress_message: true,
              steps: [
                {
                  id: "skip",
                  environment: "runner",
                  max_runtime: "10m",
                  idle_timeout: "1m",
                  if: "${{ false }}",
                  agent: { provider: "codex" },
                  prompt: [{ text: "work" }],
                },
              ],
            },
          ],
        },
        { organizationId: ORGANIZATION },
      );
      const receipt = await f.store.persistManualEvent({
        organizationId: ORGANIZATION,
        projectId: project.id,
        deliveryId: randomUUID(),
        source: "linear.issue",
        payload: {},
        receivedAt: f.clock.date(),
      });
      assert.equal(receipt.status, "accepted");
      const readReceipt = f.store.findProviderEventReceiptById.bind(f.store);
      vi.spyOn(f.store, "findProviderEventReceiptById").mockImplementation(async (id) => {
        const stored = await readReceipt(id);
        return stored === undefined ? undefined : { ...stored, provider: "linear" };
      });
      const reactions: string[] = [];
      const triggerProvider: TriggerProvider = {
        name: "linear",
        eventNames: ["linear.issue"],
        match: async () => [
          {
            triggerName: "progress",
            triggerContext: { provider: "linear" },
            outputContext: {},
            conversation: null,
            configurationRevisionId: revision.id,
            hubConfig: revision.normalizedConfiguration,
            invocation: { status: "accepted", inputs: {}, prompt: "run" },
          },
        ],
        onDispatchAccepted: async () => {
          reactions.push("eyes");
          return { reaction: "eyes" };
        },
        onAgentExecutionCompleted: async (_trigger, _output, result, reactionState) => {
          assert.equal(result.status, "succeeded");
          assert.deepEqual(reactionState, { reaction: "eyes" });
          reactions.push("thumbs_up");
          return { reaction: "thumbs_up" };
        },
      };
      let notificationCount = 0;
      const lifecycle = createDaemonDispatchLifecycle({
        database: f.store,
        providers: [triggerProvider],
        connectionForDaemon: () => undefined,
      });
      const reporter = f.start();
      const { handler, engine } = createDurableWorkflowHandler({
        database: f.store,
        providers: [triggerProvider],
        now: f.clock.date,
        entitlements: unlimitedEntitlementsFor(f.store),
        onProgressRequested: (run) => reporter.request(run),
        onWorkflowRunAccepted: (run) => lifecycle.notifyWorkflowRunAccepted(run),
        onWorkflowRunTerminal: (run) => {
          notificationCount += 1;
          return lifecycle.notifyWorkflowRunTerminal(run);
        },
      });
      cleanup.push(async () => {
        await engine.stop();
        await lifecycle.stop();
      });
      f.provider.onWrite = () => {
        const error = new Error("provider-secret-QZX9");
        if (failure === "throws") throw error;
        if (failure === "rejects") return Promise.reject(error);
        if (failure === "hangs") return new Promise(() => {});
        return { status: "retry", afterMs: 0, notCreated: false, transient: true };
      };
      await handler(receipt.event);
      await handler(receipt.event);
      const runs = await f.store.findTriggerRunsByProviderEventReceiptId(
        receipt.event.providerEventReceiptId,
      );
      assert.equal(runs.length, 1);
      const run = runs[0]!;
      assert.equal(run.outcome, "accepted");
      await f.event(run);
      await f.clock.advanceTo(0);
      assert.equal(f.provider.requests.length, 1);
      await engine.processAvailable();
      await f.clock.advanceTo(10_000);
      await engine.processAvailable();
      await f.clock.advanceTo(120_000);
      const terminal = await f.store.findTriggerRunForOrganization(ORGANIZATION, run.id);
      assert.equal(terminal?.outcome, "accepted");
      assert.equal(terminal.status, "succeeded");
      assert.ok(terminal.terminalNotificationDeliveredAt);
      assert.equal(notificationCount, 1);
      assert.deepEqual(reactions, ["eyes", "thumbs_up"]);
      assert.deepEqual(terminal.reactionState, { reaction: "thumbs_up" });
      assert.deepEqual(
        f.provider.requests.map(({ action }) => action),
        ["create"],
      );
      assert.equal(
        (await f.store.findRunProgressMessage(ORGANIZATION, run.id))?.state,
        "abandoned",
      );
      assert.ok(f.failures.every((code) => !code.includes("provider-secret")));
    },
  );

  it("backs off both runs using one credential and lets another credential proceed", async () => {
    const f = await fixture();
    const first = await f.seed();
    const second = await f.seed({ started: false });
    const third = await f.seed({ started: false });
    f.provider.destination = (run) => ({
      credential: {
        kind: "linear-organization",
        linearOrganizationId: run.id === third.run.id ? "B" : "A",
      },
      commentId: run.id,
    });
    f.provider.onWrite = (_request, land) =>
      f.provider.requests.length === 1
        ? { status: "retry", afterMs: 65_000, notCreated: true }
        : land();
    f.start();
    await f.clock.advanceTo(0);
    assert.equal(f.provider.requests[0]?.ref["commentId"], first.run.id);
    await f.clock.advanceTo(1_000);
    await f.event(second.run);
    await f.event(third.run);
    await f.clock.advanceTo(1_000);
    assert.deepEqual(
      f.provider.requests.map(({ ref }) => ref["commentId"]),
      [first.run.id, third.run.id],
    );
    await f.clock.advanceTo(64_999);
    assert.equal(f.provider.requests.length, 2);
    await f.clock.advanceTo(66_000);
    assert.deepEqual(
      new Set(f.provider.requests.slice(2).map(({ ref }) => ref["commentId"])),
      new Set([first.run.id, second.run.id]),
    );
  });

  it("marks all acting rows on a rejected credential once and leaves other credentials usable", async () => {
    const f = await fixture();
    const first = await f.seed();
    const second = await f.seed({ started: false });
    const third = await f.seed({ started: false });
    f.provider.destination = (run) => ({
      credential: {
        kind: "linear-organization",
        linearOrganizationId: run.id === third.run.id ? "B" : "A",
      },
      commentId: run.id,
    });
    f.provider.onWrite = (request, land) =>
      request.ref["commentId"] === first.run.id
        ? { status: "unavailable", code: "credential_rejected" }
        : land();
    f.start();
    await f.clock.advanceTo(0);
    await f.event(second.run);
    await f.event(third.run);
    await f.clock.advanceTo(0);
    assert.equal((await first.read())?.failure, "credential_rejected");
    assert.equal((await second.read())?.failure, "credential_rejected");
    assert.equal((await third.read())?.state, "active");
    assert.deepEqual(f.failures, ["credential_rejected"]);
  });

  it("holds the credential slot until the stop write settles", async () => {
    const f = await fixture();
    const first = await f.seed();
    const second = await f.seed();
    const backoff = new CredentialBackoff(() => 0.5);
    const blocked = holdProgressRelease(f.store, first.run.id);
    f.provider.authorize = async (_locator, run) =>
      run.id === first.run.id ? { refused: "policy" } : "ok";

    const stopping = f.writer(backoff).write(first.scope, f.provider);
    try {
      await blocked.waitFor(stopping);
      const waiting = await f.writer(backoff).write(second.scope, f.provider);
      assert.equal(waiting.wakeAt, f.clock.now() + 250);
      assert.equal(f.provider.requests.length, 0);
    } finally {
      blocked.unblock();
      await stopping;
    }
    assert.equal((await stopping).row?.state, "refused");
    await f.writer(backoff).write(second.scope, f.provider);
    assert.equal(f.provider.requests.length, 1);
  });

  it.each<AuthorizationSlotCase>([
    {
      name: "transient authorization failure",
      authorize: async () => {
        throw new Error("authorization failed");
      },
      failure: "transient_failure",
    },
    {
      name: "credential rejection",
      authorize: async () => ({ unavailable: "credential_rejected" }),
      failure: "credential_rejected",
    },
    {
      name: "authorization unavailable",
      authorize: async () => ({ unavailable: "offline" }),
      failure: "authorization_unavailable",
    },
    {
      name: "body-secret refusal",
      authorize: async () => "ok",
      secrets: ["Paseo run: Running"],
      failure: "body_contains_secret",
    },
  ])("holds the credential slot during $name", async ({ authorize, secrets, failure }) => {
    const f = await fixture();
    const seeded = await f.seed();
    f.provider.authorize = authorize;
    f.provider.secrets = async () => secrets ?? [];
    const row = await writeWithHeldCredentialSlot(f, seeded, f.provider);
    assert.equal(row?.failure, failure);
    assert.equal(f.provider.requests.length, 0);
  });

  const githubReference = {
    credential: { kind: "progress-token" },
    repository: "acme/widgets",
    issueNumber: 1,
    commentId: 2,
  } satisfies StoredRef;

  it.each([
    {
      name: "unknown-create stop",
      adopted: undefined,
      state: "abandoned",
      failure: "create_unknown",
    },
    {
      name: "non-OK adoption stop",
      adopted: { status: "refused", code: "public_repository" },
      state: "refused",
      failure: "public_repository",
    },
    {
      name: "successful adoption release",
      adopted: { status: "ok", ref: githubReference },
      state: "active",
      failure: null,
    },
  ] satisfies {
    name: string;
    adopted: Awaited<ReturnType<GitHubProgressProvider["adopt"]>>;
    state: string;
    failure: string | null;
  }[])("holds the credential slot during $name", async ({ adopted, state, failure }) => {
    const f = await fixture();
    const seeded = await f.seed({
      state: "creating",
      reference: githubReference,
      providerName: "github",
    });
    await f.clock.advanceTo(60_000);
    const provider = new GitHubProgressProvider({
      database: f.store,
      settings: readRunProgressSettings({}),
      fetch: async () => assert.fail("Unexpected GitHub request during adoption test"),
    });
    const adopt = vi.spyOn(provider, "adopt").mockResolvedValue(adopted);
    const row = await writeWithHeldCredentialSlot(f, seeded, provider);
    assert.equal(adopt.mock.calls.length, 1);
    assert.equal(row?.state, state);
    assert.equal(row?.failure, failure);
  });

  it("restarts a durable final retry chain when the run finished while Hub was down", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    await run.finish();
    f.provider.onWrite = (_request, land) =>
      f.provider.requests.length <= 5 ? { status: "retry", afterMs: 0, notCreated: false } : land();
    const reporter = f.start();
    await f.clock.advanceTo(65_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 5_000, 20_000, 65_000],
    );
    assert.equal((await run.read())?.finalFailures, 4);
    reporter.stop();
    await f.clock.advanceTo(185_000);
    f.start();
    await f.clock.advanceTo(484_999);
    assert.equal(f.provider.requests.length, 5);
    assert.equal((await run.read())?.finalFailures, 5);
    await f.clock.advanceTo(485_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 5_000, 20_000, 65_000, 185_000, 485_000],
    );
    assert.equal((await run.read())?.state, "finished");
  });
});

describe("progress scheduling", () => {
  it("serializes independent reporters through two pooled Postgres connections", async () => {
    const postgres = await createTimelinePostgresHarness();
    cleanup.push(() => postgres.close());
    const [first, second] = await Promise.all([postgres.connect(), postgres.connect()]);
    assert.notEqual(first.pid, second.pid);
    await postgres.runtime.query(
      "insert into organization (id, name, slug) values ($1, 'Progress', 'progress')",
      [ORGANIZATION],
    );
    const { track, drain } = trackDatabaseWork();
    const f = await fixture(track(first.database), drain);
    const run = await f.seed();
    const otherBus = new RunTimelineBus();
    f.start();
    f.start(120, otherBus, track(second.database));
    await f.clock.advanceTo(0);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create"],
    );
    const blocked = Promise.withResolvers<void>();
    cleanup.push(() => blocked.resolve());
    f.provider.onWrite = async (request, land) => {
      if (request.body.includes("Running")) await blocked.promise;
      return land();
    };
    await f.clock.advanceTo(2_000);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(20_000);
    assert.equal(f.provider.requests.length, 2);
    await run.finish();
    otherBus.publish(run.run.id, 1000);
    await f.clock.advanceTo(24_000);
    assert.equal(f.provider.requests.length, 2);
    blocked.resolve();
    await f.clock.advanceTo(25_000);
    assert.equal(f.provider.requests.length, 3);
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
    assert.equal((await run.read())?.state, "finished");
  }, 120_000);

  it("receives timeline events when every per-run stream subscription is in use", async () => {
    const f = await fixture();
    const run = await f.seed();
    const constrainedBus = new RunTimelineBus({ maxSubscriptions: 1 });
    const release = constrainedBus.subscribe("stream", () => {});
    cleanup.push(release);
    f.start(120, constrainedBus);
    await f.clock.advanceTo(0);
    await f.event(run.run, "tool_finished", 1);
    constrainedBus.publish(run.run.id, 2);
    await f.clock.advanceTo(20_000);
    assert.deepEqual(
      f.provider.requests.map(({ action }) => action),
      ["create", "edit"],
    );
  });

  it("switches to one-minute pacing for a run older than fifteen minutes", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start();
    await f.clock.advanceTo(920_000);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(920_000);
    assert.equal(f.provider.requests.length, 2);
    await f.event(run.run, "tool_finished", 2);
    await f.clock.advanceTo(979_999);
    assert.equal(f.provider.requests.length, 2);
    await f.clock.advanceTo(980_000);
    assert.equal(f.provider.requests.length, 3);
  });

  it("stops regular edits after eight consecutive failures and still delivers the final edit", async () => {
    const f = await fixture();
    const run = await f.seed();
    f.start();
    await f.clock.advanceTo(0);
    f.provider.onWrite = (request, land) =>
      request.body.includes("Running")
        ? { status: "retry", notCreated: false, afterMs: 0 }
        : land();
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(160_000);
    assert.equal(f.provider.requests.length, 9);
    assert.equal((await run.read())?.failedEdits, 8);
    assert.equal((await run.read())?.editCount, 8);
    await f.event(run.run, "tool_finished", 2);
    await f.clock.advanceTo(180_000);
    assert.equal(f.provider.requests.length, 9);
    await run.finish();
    await f.clock.advanceTo(180_000);
    assert.equal(f.provider.requests.length, 10);
    assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
  });

  it("abandons a final edit that remains unavailable for six hours", async () => {
    const f = await fixture();
    const run = await f.seed({ state: "active" });
    await run.finish();
    f.provider.onWrite = () => ({ status: "retry", notCreated: false, afterMs: 900_000 });
    f.start();
    await f.clock.advanceTo(6 * 60 * 60_000 - 1);
    assert.equal((await run.read())?.state, "active");
    await f.clock.advanceTo(6 * 60 * 60_000);
    assert.equal((await run.read())?.state, "abandoned");
    assert.equal((await run.read())?.failure, "final_retry_expired");
  });
});

it("shares leases and credential cooldowns with a separate Hub process", async () => {
  const container = await testPostgresContainer().start();
  cleanup.push(async () => {
    await container.stop();
  });
  const connection = container.getConnectionUri();
  const postgres = await createPostgresTestRuntime(connection);
  cleanup.push(() => postgres.runtime.close());
  await postgres.runtime.query(
    "insert into organization (id, name, slug) values ($1, 'Progress', 'progress')",
    [ORGANIZATION],
  );
  const f = await fixture(postgres.database);

  for (const exit of ["complete", "crash"] as const) {
    await expectExternalLeaseRecovery(f, connection, exit);
  }
  await expectExternalCredentialCooldown(f, connection);
}, 120_000);

async function expectExternalLeaseRecovery(
  f: Awaited<ReturnType<typeof fixture>>,
  connection: string,
  exit: "complete" | "crash",
): Promise<void> {
  const run = await f.seed({ state: "active" });
  const scope = { triggerRunId: run.run.id, organizationId: ORGANIZATION };
  const child = startExternalWriter(connection, scope, f.clock.now());
  const body = await externalMessage(child);
  assert.match(body, /Paseo run: Running/u);
  const old = await run.read();
  assert.ok(old?.leaseOwner);
  const firstRequest = f.provider.requests.length;

  await run.finish();
  const replacement = f.writer();
  const blocked = await replacement.write(scope, f.provider);
  assert.equal(blocked.wakeAt, f.clock.now() + 5_000);
  assert.equal(f.provider.requests.length, firstRequest);
  assert.equal((await run.read())?.leaseOwner, old.leaseOwner);

  await exitExternalWriter(child, exit);

  if (exit === "crash") {
    await f.clock.advanceTo(59_999);
    assert.equal((await replacement.write(scope, f.provider)).row?.leaseOwner, old.leaseOwner);
    await f.clock.advanceTo(60_000);
  }
  await replacement.write(scope, f.provider);
  assert.equal(f.provider.requests.length, firstRequest + 1);
  assert.match(f.provider.requests.at(-1)?.body ?? "", /Paseo run: Succeeded/u);
  assert.equal((await run.read())?.state, "finished");
  if (exit === "crash") assert.equal((await run.read())?.compensationRequestedGen, 2);
}

async function exitExternalWriter(
  child: ReturnType<typeof startExternalWriter>,
  exit: "complete" | "crash",
): Promise<void> {
  const exited = once(child, "exit");
  if (exit === "complete") child.send("land");
  else child.kill("SIGKILL");
  assert.deepEqual(await exited, exit === "complete" ? [0, null] : [null, "SIGKILL"]);
}

async function expectExternalCredentialCooldown(
  f: Awaited<ReturnType<typeof fixture>>,
  connection: string,
): Promise<void> {
  const origin = f.clock.monotonic();
  const rateLimited = await f.seed({ state: "active" });
  const sibling = await f.seed({
    state: "active",
    reference: { ...REFERENCE, commentId: "postgres sibling" },
  });
  const child = startExternalWriter(
    connection,
    { organizationId: ORGANIZATION, triggerRunId: rateLimited.run.id },
    f.clock.now(),
  );
  assert.match(await externalMessage(child), /Paseo run: Running/u);
  const replacement = f.writer();
  const scope = { organizationId: ORGANIZATION, triggerRunId: sibling.run.id };
  const authorizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.provider.authorize = async () => {
    authorizing.resolve();
    await resume.promise;
    return "ok";
  };
  const firstAdmission = replacement.write(scope, f.provider);
  await authorizing.promise;
  const recorded = externalMessage(child);
  child.send("rate-limit");
  assert.equal(await recorded, "cooldown recorded");
  assert.equal((await rateLimited.read())?.credentialRetryAt?.getTime(), f.clock.now() + 65_000);
  const count = f.provider.requests.length;
  await f.clock.advanceTo(origin + 1_000);
  resume.resolve();
  assert.equal((await firstAdmission).wakeAt, f.clock.now() + 64_000);
  assert.equal((await sibling.read())?.editCount, 0);
  assert.equal(f.provider.requests.length, count);
  await f.clock.advanceTo(origin + 64_999);
  await replacement.write(scope, f.provider);
  assert.equal(f.provider.requests.length, count);
  assert.equal((await sibling.read())?.editCount, 0);
  await f.clock.advanceTo(origin + 65_000);
  await replacement.write(scope, f.provider);
  assert.equal(f.provider.requests.length, count + 1);
  assert.equal(f.provider.requests.at(-1)?.time, origin + 65_000);
  assert.equal(f.provider.requests.at(-1)?.ref["commentId"], "postgres sibling");
  const exited = once(child, "exit");
  child.send("close");
  assert.deepEqual(await exited, [0, null]);
}

async function externalMessage(child: ReturnType<typeof startExternalWriter>): Promise<string> {
  const message: unknown[] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => {
      throw new Error("Writer exited before sending");
    }),
  ]);
  const [body] = message;
  assert.ok(typeof body === "string");
  return body;
}

function startExternalWriter(
  connection: string,
  scope: { triggerRunId: string; organizationId: string },
  now: number,
) {
  const source = `
    import { once } from "node:events";
    import { createDatabase } from "./src/db/pg.ts";
    import { postgresDatabaseRuntime } from "./src/db/runtime/index.ts";
    import { CredentialBackoff } from "./src/run-progress/backoff.ts";
    import { progressClock } from "./src/run-progress/types.ts";
    import { MessageWriter } from "./src/run-progress/writer.ts";

    const { runtime, locks } = await postgresDatabaseRuntime(process.env.PASEO_REPORTER_TEST_DATABASE, { max: 1 });
    try {
      const writer = new MessageWriter({
        database: createDatabase(runtime, locks),
        clock: { ...progressClock, now: () => ${JSON.stringify(now)} },
        settings: { minEditSeconds: 20, maxEdits: 120, retentionDays: 30 },
        signal: new AbortController().signal,
        backoff: new CredentialBackoff(),
        report: () => {},
      });
      const result = await writer.write(${JSON.stringify(scope)}, {
        name: "linear",
        maxBodyChars: 4000,
        authorize: async () => "ok",
        secrets: async () => [],
        edit: async (_ref, body) => {
          const landing = once(process, "message");
          process.send(body);
          const [instruction] = await landing;
          if (instruction === "rate-limit") return { status: "retry", afterMs: 65000, notCreated: false };
          return { status: "ok" };
        },
      });
      if (result.row?.editCount !== 1) process.exitCode = 2;
      if (result.row?.credentialRetryAt != null) {
        const finished = once(process, "message");
        process.send("cooldown recorded");
        await finished;
      }
    } finally {
      await runtime.close();
      process.disconnect();
    }
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--eval", source], {
    env: { ...process.env, PASEO_REPORTER_TEST_DATABASE: connection },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  });
  return child;
}

it("keeps the lease recoverable if recording a write and its repair request both fail", async () => {
  const f = await fixture();
  const run = await f.seed({ state: "active" });
  const update = f.store.updateRunProgressMessage.bind(f.store);
  let failOnce = true;
  vi.spyOn(f.store, "updateRunProgressMessage").mockImplementation(async (input) => {
    if (failOnce && input.patch.lastRenderedHash !== undefined) {
      failOnce = false;
      throw new Error("database unavailable");
    }
    return update(input);
  });
  vi.spyOn(f.store, "requestCompensation").mockRejectedValueOnce(new Error("database unavailable"));
  f.start();
  await f.clock.advanceTo(0);
  await f.event(run.run, "tool_finished", 1);
  await f.clock.advanceTo(0);
  assert.equal(f.provider.requests.length, 1);
  const old = await run.read();
  assert.ok(old?.leaseOwner);
  assert.deepEqual(f.failures, ["outcome_record_failed"]);
  await f.clock.advanceTo(60_000);
  assert.equal(f.provider.requests.length, 2);
  assert.equal((await run.read())?.compensationDoneGen, 1);
});

it("repairs an aborted edit that reports success after the final settle", async () => {
  const f = await fixture();
  const run = await f.seed();
  const late = Promise.withResolvers<void>();
  let aborted = false;
  f.provider.onWrite = async (request, land, signal) => {
    if (request.time === 20_000) {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      await late.promise;
    }
    return land();
  };
  f.start();
  await f.clock.advanceTo(0);
  await f.event(run.run, "tool_finished", 1);
  await f.clock.advanceTo(20_000);
  await run.finish();
  await f.clock.advanceTo(30_000);
  assert.equal(aborted, true);
  assert.equal((await run.read())?.compensationRequestedGen, 1);
  await f.clock.advanceTo(190_000);
  assert.deepEqual(
    f.provider.requests.map(({ time }) => time),
    [0, 20_000, 32_000, 34_000, 152_000],
  );
  const settled = await run.read();
  assert.ok(settled);
  assert.equal(settled.compensationRequestedGen, settled.compensationDoneGen);
  late.resolve();
  await f.clock.advanceTo(190_000);
  assert.match(f.provider.visible.get("comment") ?? "", /Running/u);
  assert.equal((await run.read())?.compensationRequestedGen, settled.compensationDoneGen + 1);
  await f.clock.advanceTo(245_000);
  assert.match(f.provider.visible.get("comment") ?? "", /Succeeded/u);
  assert.equal((await run.read())?.compensationDoneGen, settled.compensationDoneGen + 1);
});

it("paces the running message from a timed-out attempt rather than from its previous success", async () => {
  const f = await fixture();
  const run = await f.seed();
  f.provider.onWrite = (request, land) =>
    request.time === 20_000 ? new Promise(() => {}) : land();
  f.start();
  await f.clock.advanceTo(0);
  await f.event(run.run, "tool_finished", 1);
  await f.clock.advanceTo(20_000);
  assert.equal((await run.read())?.editCount, 1);
  assert.equal((await run.read())?.lastRegularAttemptAt?.getTime(), f.clock.now());
  await f.clock.advanceTo(30_000);
  await f.event(run.run, "tool_finished", 2);
  await f.clock.advanceTo(39_999);
  assert.deepEqual(
    f.provider.requests.map(({ time }) => time),
    [0, 20_000],
  );
  await f.clock.advanceTo(40_000);
  assert.match(f.provider.visible.get("comment") ?? "", /2 commands/u);
  await f.clock.advanceTo(41_000);
  await f.event(run.run, "tool_finished", 3);
  await f.clock.advanceTo(41_000);
  assert.equal((await run.read())?.editCount, 2);
  assert.match(f.provider.visible.get("comment") ?? "", /3 commands/u);
});

it.each(["success", "applied 5xx"] as const)(
  "blocks a changed 121st regular edit after first result %s",
  async (result) => {
    const f = await fixture();
    const run = await f.seed();
    const regularBodies: string[] = [];
    f.provider.onWrite = async (request, land) => {
      const row = await run.read();
      if (request.action === "edit" && row?.lastRegularAttemptAt?.getTime() === f.clock.now()) {
        regularBodies.push(request.body);
        if (regularBodies.length === 1 && result === "applied 5xx") {
          land();
          return { status: "retry", notCreated: false, afterMs: 0, transient: true };
        }
      }
      return land();
    };
    f.start();
    await f.clock.advanceTo(0);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(20_000);
    assert.equal((await run.read())?.editCount, 1);
    if (result === "applied 5xx") {
      assert.equal((await run.read())?.compensationRequestedGen, 1);
      assert.match(f.provider.visible.get("comment") ?? "", /1 command/u);
    }
    for (let count = 2; count <= 121; count += 1) {
      const now = count * 61_000;
      await f.clock.advanceTo(now);
      await f.event(run.run, "tool_finished", count);
      await f.clock.advanceTo(now);
    }
    assert.equal(regularBodies.length, 120);
    assert.equal((await run.read())?.editCount, 120);
    assert.match(f.provider.visible.get("comment") ?? "", /120 commands/u);
  },
);

it("blocks a send when ownership changes during the final read with both deadlines live", async () => {
  const f = await fixture();
  const run = await f.seed({ state: "active" });
  await run.finish();
  let authorized = false;
  let transferred = false;
  f.provider.authorize = async () => {
    authorized = true;
    return "ok";
  };
  const read = f.store.findRunProgressMessage.bind(f.store);
  vi.spyOn(f.store, "findRunProgressMessage").mockImplementation(async (...args) => {
    const row = await read(...args);
    if (!authorized || transferred) return row;
    transferred = true;
    assert.ok(row?.leaseOwner);
    await f.clock.advanceTo(500);
    assert.ok(await run.update(row.leaseOwner, row.version, {}));
    assert.ok(await run.acquire("replacement"));
    return read(...args);
  });
  const scope = { organizationId: ORGANIZATION, triggerRunId: run.run.id };
  await f.writer().write(scope, f.provider);
  assert.ok(transferred);
  assert.deepEqual(f.provider.requests, []);
  assert.equal((await run.read())?.leaseOwner, "replacement");
});

it("rechecks a memory credential cooldown published during another writer's authorization", async () => {
  const f = await fixture();
  const first = await f.seed({ state: "active" });
  const second = await f.seed({
    state: "active",
    reference: { ...REFERENCE, commentId: "memory sibling" },
  });
  const firstWriter = f.writer();
  const secondWriter = f.writer();
  const authorizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.provider.authorize = async (_locator, run) => {
    if (run.id === second.run.id) {
      authorizing.resolve();
      await resume.promise;
    }
    return "ok";
  };
  f.provider.onWrite = (_request, land) =>
    f.provider.requests.length === 1
      ? { status: "retry", notCreated: false, afterMs: 65_000 }
      : land();
  const scope = { organizationId: ORGANIZATION, triggerRunId: second.run.id };
  const firstAdmission = secondWriter.write(scope, f.provider);
  await authorizing.promise;
  await firstWriter.write({ organizationId: ORGANIZATION, triggerRunId: first.run.id }, f.provider);
  await f.clock.advanceTo(1_000);
  resume.resolve();
  assert.equal((await firstAdmission).wakeAt, f.clock.now() + 64_000);
  assert.equal((await second.read())?.editCount, 0);
  assert.equal(f.provider.requests.length, 1);
  await f.clock.advanceTo(64_999);
  await secondWriter.write(scope, f.provider);
  assert.equal(f.provider.requests.length, 1);
  await f.clock.advanceTo(65_000);
  await secondWriter.write(scope, f.provider);
  assert.deepEqual(
    f.provider.requests.map(({ time }) => time),
    [0, 65_000],
  );
  assert.equal(f.provider.requests.at(-1)?.ref["commentId"], "memory sibling");
  assert.equal((await second.read())?.editCount, 1);
});

it("bounds the lifetime of never-settling edits after the reporter stops", async () => {
  const f = await fixture();
  const observers = new LateWriteObservers();
  const runs = [];
  const signals: AbortSignal[] = [];
  // Each run hands over a new edit about every 40 s while the earlier ones stay unsettled.
  for (let index = 0; index < 8; index += 1) {
    runs.push(
      await f.seed({
        state: "active",
        reference: {
          ...REFERENCE,
          credential: {
            kind: "linear-organization",
            linearOrganizationId: String(index),
          },
        },
      }),
    );
  }
  f.provider.onWrite = (_request, _land, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  };
  const reporter = f.start(120, f.bus, f.store, observers);
  await f.clock.advanceTo(0);
  for (const { run } of runs) await f.event(run, "tool_finished", 1);
  await f.clock.advanceTo(150_000);
  assert.equal(signals.length, 32);
  assert.equal(observers.size, 32);
  reporter.stop();
  assert.ok(signals.every((signal) => signal.aborted));
  await f.clock.advanceTo(451_000);
  assert.equal(f.provider.requests.length, 32);
  assert.equal(observers.size, 32);
  await f.clock.advanceTo(740_000);
  assert.ok(observers.size > 0 && observers.size < 32);
  await f.clock.advanceTo(750_000);
  assert.equal(observers.size, 0);
});

it("evicts the oldest late-write observation at 256 entries", async () => {
  const clock = new FakeClock();
  const observers = new LateWriteObservers();
  const observations = [];
  const repairs: number[] = [];
  for (let index = 0; index < 260; index += 1) {
    const write = Promise.withResolvers<ProgressCall>();
    observers.observe(write.promise, clock, {
      signal: AbortSignal.abort(),
      repair: async () => {
        repairs.push(index);
      },
      report: () => assert.fail("unexpected repair error"),
    });
    observations.push(write);
  }
  assert.equal(observers.size, 256);
  for (const index of [0, 3, 4, 259]) observations[index]!.resolve({ status: "ok" });
  await clock.advanceTo(0);
  assert.deepEqual(repairs, [4, 259]);
  assert.equal(observers.size, 254);
  await clock.advanceTo(600_000);
  assert.equal(observers.size, 0);
});

it.each(["memory", "embedded Postgres"] as const)(
  "paces local edits from the actual send after a delayed final read in %s",
  async (backend) => {
    const f = await fixture(backend === "memory" ? undefined : await embedded());
    const run = await f.seed();
    const read = f.store.findRunProgressMessage.bind(f.store);
    let delayNextRead = false;
    f.provider.secrets = async () => {
      if (f.clock.monotonic() === 20_000) delayNextRead = true;
      return [];
    };
    vi.spyOn(f.store, "findRunProgressMessage").mockImplementation(async (...args) => {
      if (delayNextRead) {
        delayNextRead = false;
        await new Promise<void>((resolve) => f.clock.timer(resolve, 5_000));
      }
      return read(...args);
    });
    f.provider.onWrite = (request, land) =>
      request.time === 25_000 ? { status: "retry", notCreated: false, afterMs: 1 } : land();
    f.start();
    await f.clock.advanceTo(0);
    await f.event(run.run, "tool_finished", 1);
    await f.clock.advanceTo(20_000);
    const reservedAt = f.clock.now();
    assert.equal((await run.read())?.lastRegularAttemptAt?.getTime(), reservedAt);
    assert.equal((await run.read())?.editCount, 1);
    assert.equal(f.provider.requests.length, 1);

    await f.clock.advanceTo(25_000);
    assert.equal((await run.read())?.lastRegularAttemptAt?.getTime(), reservedAt);
    await f.event(run.run, "tool_finished", 2);
    await f.clock.advanceTo(44_999);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 25_000],
    );
    assert.equal((await run.read())?.editCount, 1);
    await f.clock.advanceTo(45_000);
    assert.deepEqual(
      f.provider.requests.map(({ time }) => time),
      [0, 25_000, 45_000],
    );
    assert.equal((await run.read())?.editCount, 2);
  },
);

it.each([
  { acknowledgedAt: 599_999, repair: true },
  { acknowledgedAt: 600_001, repair: false },
])(
  "checks the observation deadline at $acknowledgedAt ms with expiry still queued",
  async ({ acknowledgedAt, repair }) => {
    let elapsed = 0;
    const queued = new FakeClock();
    const clock: ProgressClock = {
      now: queued.now,
      monotonic: () => elapsed,
      timer: queued.timer.bind(queued),
    };
    const observers = new LateWriteObservers();
    const write = Promise.withResolvers<ProgressCall>();
    const requestRepair = vi.fn(async () => {});
    observers.observe(write.promise, clock, {
      signal: AbortSignal.abort(),
      repair: requestRepair,
      report: () => assert.fail("unexpected repair error"),
    });

    elapsed = acknowledgedAt;
    assert.equal(observers.size, 1);
    write.resolve({ status: "ok" });
    await nextTurn();

    assert.equal(requestRepair.mock.calls.length, Number(repair));
    assert.equal(observers.size, 0);
  },
);

it.each(["memory", "embedded Postgres", "pooled Postgres"] as const)(
  "reserves one regular edit for concurrent replays of a lease in %s",
  async (backend) => {
    let database: Database | undefined;
    let peer: Database | undefined;
    if (backend === "embedded Postgres") database = await embedded();
    if (backend === "pooled Postgres") {
      const postgres = await createTimelinePostgresHarness();
      cleanup.push(() => postgres.close());
      await postgres.runtime.query(
        "insert into organization (id, name, slug) values ($1, 'Progress', 'progress')",
        [ORGANIZATION],
      );
      const [first, second] = await Promise.all([postgres.connect(), postgres.connect()]);
      assert.notEqual(first.pid, second.pid);
      database = first.database;
      peer = second.database;
    }
    const f = await fixture(database);
    const run = await f.seed({ state: "active" });
    const lease = await run.acquire("writer");
    assert.ok(lease);
    const request: AdmitProgressWriteInput = {
      triggerRunId: run.run.id,
      organizationId: ORGANIZATION,
      owner: "writer",
      version: lease.version,
      state: "active",
      key: "test-credential",
      reservation: "regular",
      now: f.clock.date(),
    };
    assert.deepEqual(
      await Promise.all([
        f.store.admitProgressWrite(request),
        (peer ?? f.store).admitProgressWrite(request),
      ]),
      [{ status: "admitted" }, { status: "admitted" }],
    );
    assert.equal((await run.read())?.editCount, 1);
    assert.deepEqual((await run.read())?.lastRegularAttemptAt, request.now);

    const nextLease = await run.acquire("writer");
    assert.ok(nextLease && nextLease.version !== lease.version);
    assert.deepEqual(await f.store.admitProgressWrite({ ...request, version: nextLease.version }), {
      status: "admitted",
    });
    assert.equal((await run.read())?.editCount, 2);
  },
  120_000,
);
