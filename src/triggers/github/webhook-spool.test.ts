import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { DatabaseUnavailableError } from "../../db/errors.js";
import type { ProviderEventAcceptance } from "../../db/types.js";
import { logger } from "../../logger.js";
import { readWebhookSpoolSettings } from "../../runtime-configuration/webhook-spool.js";
import { ProviderSourceNotAcceptingError } from "./webhook-replay.js";
import { WebhookSpool, type SpoolDelivery, type SpoolFileSystem } from "./webhook-spool.js";
import { createWebhookSource, type WebhookEndpoint, type WebhookSourceOptions } from "./webhook.js";

const SECRET = "spool-webhook-secret-canary";
const BODY_CANARY = "spool-payload-canary";
const HEADER_CANARY = "spool-extra-header-canary";
const BODY = JSON.stringify({
  installation: { id: 42 },
  repository: { id: 100, full_name: "example/repo" },
  marker: BODY_CANARY,
  ref: "refs/heads/main",
  after: "test-commit",
});
const SIGNATURE = `sha256=${createHmac("sha256", SECRET).update(BODY).digest("hex")}`;
const SIGNATURE_HASH = createHash("sha256").update(SIGNATURE).digest("hex");
const RECEIVED = "2025-01-01T00:00:00.000Z";
const DROPPED = { status: "dropped", receiptId: "receipt", reason: "no_project_route" } as const;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

describe("GitHub webhook disk spool", () => {
  it("rejects a bad signature without writing and never logs or stores signature or secret", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const badSignature = "sha256=bad-signature-canary";
    const { root, path, spool } = await fixture();
    await spool.announce();
    const endpoint = source(spool);

    assert.equal((await endpoint.handle(request("bad", badSignature))).status, 401);
    assert.deepEqual(await fs.readdir(root), []);
    assert.equal((await endpoint.handle(request("good"))).status, 200);

    const [name] = await files(path);
    assert.ok(name);
    const contents = await fs.readFile(join(path, name), "utf8");
    const stored = await spool.read(name);
    assert.ok(stored);
    assert.deepEqual(JSON.parse(contents), {
      v: 1,
      deliveryId: "good",
      eventType: "push",
      signatureHash: SIGNATURE_HASH,
      receivedAt: stored.receivedAt,
      body: BODY,
      bodySha256: createHash("sha256").update(BODY).digest("hex"),
    });
    for (const canary of [SECRET, SIGNATURE, badSignature, HEADER_CANARY]) {
      assert.ok(!contents.includes(canary));
    }
    await assertPrivate(path, name);
    const logs = JSON.stringify([info.mock.calls, warn.mock.calls]);
    for (const canary of [SECRET, SIGNATURE, badSignature, BODY_CANARY, HEADER_CANARY, root]) {
      assert.ok(!logs.includes(canary));
    }
  });

  it("syncs the file, links, then syncs the directory before replying 200", async () => {
    const steps: string[] = [];
    const directorySync = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const disk: SpoolFileSystem = {
      ...fs,
      open: async (path, flags, mode) => {
        const handle = await fs.open(path, flags, mode);
        return {
          close: () => handle.close(),
          writeFile: handle.writeFile.bind(handle),
          async sync() {
            steps.push(flags === "wx" ? "file sync" : `${basename(path)} sync`);
            if (basename(path) === "github") {
              entered.resolve();
              await directorySync.promise;
            }
            await handle.sync();
          },
        };
      },
      async link(from, to) {
        steps.push("link");
        await fs.link(from, to);
      },
    };
    const { spool } = await fixture({ disk });
    const response = source(spool)
      .handle(request("sync-order"))
      .then((result) => {
        steps.push("response");
        return result;
      });
    await Promise.race([entered.promise, response]);
    try {
      assert.deepEqual(steps, ["file sync", "link", "github sync"]);
    } finally {
      directorySync.resolve();
      await response;
    }
    assert.equal((await response).status, 200);
    assert.equal(steps.at(-1), "response");
  });

  it("restarts from disk and replays oldest first with the original receivedAt", async () => {
    const { settings, path, spool } = await fixture();
    const later = "2025-01-02T00:00:00.000Z";
    assert.ok(await spool.append(delivery("later", later)));
    assert.ok(await spool.append(delivery("earlier")));
    assert.ok(await spool.append(delivery("earlier", later)));
    const replayed: Array<[string, string]> = [];
    const endpoint = source(new WebhookSpool(settings), {
      replay: true,
      async accept(input) {
        replayed.push([input.deliveryId, input.receivedAt.toISOString()]);
        assert.equal(input.dropReason, undefined);
        return DROPPED;
      },
    });
    await endpoint.start(async () => undefined);
    await vi.waitFor(async () => assert.deepEqual(await files(path), []));
    assert.deepEqual(replayed, [
      ["earlier", RECEIVED],
      ["later", later],
    ]);
  });

  it("passes the same provider event receipt to the handler on replay and live redelivery", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("repeat")));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const endpoint = source(spool, { replay: true, accept: async (input) => accepted(input) });
    await endpoint.start(async (event) => {
      calls.push(event.providerEventReceiptId);
      if (calls.length !== 1) return;
      entered.resolve();
      await release.promise;
    });
    try {
      await entered.promise;
      assert.equal((await endpoint.handle(request("repeat"))).status, 200);
      assert.deepEqual(calls, ["durable-receipt", "durable-receipt"]);
      assert.equal((await files(path)).length, 1);
    } finally {
      release.resolve();
    }
    await vi.waitFor(async () => assert.deepEqual(await files(path), []));
  });

  it("retries push sync on replay when the database goes down after accepting a push", async () => {
    const { path, spool } = await fixture();
    const calls: string[] = [];
    const endpoint = source(spool, {
      replay: true,
      async accept(input) {
        calls.push("accept");
        return accepted(input);
      },
      async synchronizePush() {
        calls.push("sync");
        if (calls.length === 2) throw new DatabaseUnavailableError();
      },
    });
    assert.equal((await endpoint.handle(request("push-sync"))).status, 200);
    assert.equal((await files(path)).length, 1);
    assert.deepEqual(calls, ["accept", "sync"]);
    await endpoint.start(async () => {
      calls.push("dispatch");
    });
    await vi.waitFor(async () => assert.deepEqual(await files(path), []));
    assert.deepEqual(calls, ["accept", "sync", "accept", "sync", "dispatch"]);
  });

  it("does not expose a truncated final file when a write fails before link", async () => {
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { path, spool } = await fixture({
      disk: {
        ...fs,
        async open(filePath, flags, mode) {
          const handle = await fs.open(filePath, flags, mode);
          if (flags !== "wx") return handle;
          return {
            close: () => handle.close(),
            sync: () => handle.sync(),
            async writeFile() {
              await handle.writeFile('{"v":');
              written.resolve();
              await release.promise;
              throw Object.assign(new Error("partial write"), { code: "ENOSPC" });
            },
          };
        },
      },
    });
    const response = source(spool).handle(request("partial"));
    try {
      await Promise.race([written.promise, response]);
      assert.deepEqual(await files(path), []);
    } finally {
      release.resolve();
      await response;
    }
    assert.equal((await response).status, 503);
    assert.deepEqual(await files(path), []);
    assert.deepEqual(await fs.readdir(join(path, "tmp")), []);
  });

  it("cleans stale temp files and quarantines truncated and checksum-bad final files", async () => {
    const { settings, path, spool } = await fixture();
    for (const id of ["truncated", "checksum", "healthy"])
      assert.ok(await spool.append(delivery(id)));
    const stale = join(path, "tmp", `${randomUUID()}.tmp`);
    const fresh = join(path, "tmp", `${randomUUID()}.tmp`);
    await fs.writeFile(stale, BODY);
    await fs.writeFile(fresh, BODY);
    await fs.utimes(stale, new Date(0), new Date(0));
    await fs.writeFile(join(path, nameFor("truncated")), '{"v":');
    const checksumPath = join(path, nameFor("checksum"));
    const checksum = await fs.readFile(checksumPath, "utf8");
    await fs.writeFile(checksumPath, checksum.replace(BODY_CANARY, "corrupt"));
    const calls: string[] = [];
    const endpoint = source(new WebhookSpool(settings), {
      replay: true,
      async accept(input) {
        calls.push(input.deliveryId);
        return DROPPED;
      },
    });
    await endpoint.start(async () => undefined);
    await vi.waitFor(async () => assert.deepEqual(await files(path), []));
    assert.deepEqual(calls, ["healthy"]);
    assert.deepEqual(await fs.readdir(join(path, "tmp")), [basename(fresh)]);
    assert.equal((await fs.readdir(join(path, "quarantine"))).length, 2);
  });

  it("enforces byte and file caps across concurrent requests", async () => {
    const { path, settings, spool } = await fixture({ maxFiles: 1 });
    const peer = new WebhookSpool(settings);
    const statuses = await Promise.all(
      [source(spool), source(peer)].map(async (endpoint, i) => {
        return (await endpoint.handle(request(`concurrent-${i}`))).status;
      }),
    );
    assert.deepEqual(
      statuses.toSorted((a, b) => a - b),
      [200, 503],
    );
    assert.equal((await files(path)).length, 1);

    const bytes = await fixture({ maxBytes: 1 });
    const capped = await source(bytes.spool).handle(request("byte-cap"));
    assert.equal(capped.status, 503);
    assert.deepEqual(await capped.json(), { error: "database_unavailable" });
    assert.deepEqual(await files(bytes.path), []);
  });

  it("returns 503 for disk errors, an unwritable directory, and an off setting", async () => {
    const disk: SpoolFileSystem = {
      ...fs,
      link() {
        return Promise.reject(
          Object.assign(new Error(`${SECRET} ${SIGNATURE} ${BODY_CANARY}`), { code: "EIO" }),
        );
      },
    };
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const broken = await fixture({ disk });
    const endpoint = source(broken.spool);
    assert.equal((await endpoint.handle(request("eio"))).status, 503);
    assert.equal((await endpoint.handle(request("eio-again"))).status, 503);
    assert.deepEqual(await files(broken.path), []);
    assert.equal(warn.mock.calls.length, 1);
    assert.deepEqual(warn.mock.calls[0]?.[0], {
      deliveryId: "eio",
      eventType: "push",
      errorClass: "SpoolDiskError",
    });

    const missing = await fixture();
    await fs.rmdir(missing.root);
    assert.equal((await source(missing.spool).handle(request("missing"))).status, 503);
    const disabled = await fixture({ enabled: false });
    assert.equal((await source(disabled.spool).handle(request("off"))).status, 503);
    assert.deepEqual(await fs.readdir(disabled.root), []);
  });

  it("waits for handler registration before trying replay", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("wait-handler")));
    const accept = vi.fn(async (input: Parameters<WebhookSourceOptions["accept"]>[0]) => {
      assert.equal(input.dropReason, undefined);
      return DROPPED;
    });
    const inspected = vi.spyOn(spool, "maintain");
    const endpoint = source(spool, { replay: true, accept });
    assert.equal(inspected.mock.calls.length, 0);
    await endpoint.start(async () => undefined);
    await vi.waitFor(async () => assert.deepEqual(await files(path), []));
    assert.equal(accept.mock.calls.length, 1);
  });

  it("does not reach database intake while a registered handler is unpublished", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("unpublished")));
    const clock = captureTimers();
    const accept = vi.fn(async () => DROPPED);
    let ready = false;
    const endpoint = source(spool, {
      replay: true,
      accept,
      assertReplayReady() {
        if (!ready) throw new ProviderSourceNotAcceptingError();
      },
    });
    await endpoint.start(async () => undefined);
    await expectTimer(clock, 0, 60_000);
    assert.equal(accept.mock.calls.length, 0);
    assert.equal((await files(path)).length, 1);
    ready = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await expectTimer(clock, 1, 5000);
    assert.equal(accept.mock.calls.length, 1);
    assert.deepEqual(await files(path), []);
  });

  it("logs startup status once and does not create the spool during startup", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const writable = await fixture();
    const off = await fixture({ enabled: false });
    const missing = await fixture();
    const unwritable = await fixture({
      disk: {
        ...fs,
        access: async () =>
          Promise.reject(Object.assign(new Error("not writable"), { code: "EACCES" })),
      },
    });
    await fs.rmdir(missing.root);
    await writable.spool.announce();
    await writable.spool.announce();
    await off.spool.announce();
    await missing.spool.announce();
    await unwritable.spool.announce();
    assert.deepEqual(
      info.mock.calls.map(([fields]) => fields),
      [
        { enabled: true, reason: undefined },
        { enabled: false, reason: "setting" },
        { enabled: false, reason: "directory_missing" },
        { enabled: false, reason: "directory_not_writable" },
      ],
    );
    assert.deepEqual(await fs.readdir(writable.root), []);
  });

  it("removes a delivery that another replayer already removed without failing", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("removed-twice")));
    const name = nameFor("removed-twice");

    await spool.remove(name);
    await spool.remove(name);

    assert.deepEqual(await files(path), []);
  });

  it("limits quarantine to 50 files and removes files older than seven days", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("quarantine")));
    const quarantine = join(path, "quarantine");
    await fs.mkdir(quarantine, { mode: 0o700 });
    const now = Date.now();
    const latest = Array.from({ length: 50 }, (_, i) => `${now - i}-${nameFor(`recent-${i}`)}`);
    const expired = `${now - 7 * 24 * 60 * 60_000 - 1}-${nameFor("expired")}`;
    await fs.writeFile(join(quarantine, expired), "");
    await spool.maintain();
    assert.deepEqual(await fs.readdir(quarantine), []);
    for (const name of [...latest, `${now - 50}-${nameFor("overflow")}`]) {
      await fs.writeFile(join(quarantine, name), "");
    }
    await spool.maintain();
    assert.deepEqual((await fs.readdir(quarantine)).toSorted(), latest.toSorted());
  });

  it.each([DatabaseUnavailableError, ProviderSourceNotAcceptingError])(
    "backs off and preserves files after %s without counting poison failures",
    async (RetryError) => {
      const { path, spool } = await fixture();
      assert.ok(await spool.append(delivery("retry")));
      assert.ok(await spool.append(delivery("next", "2025-01-02T00:00:00.000Z")));
      const clock = captureTimers();
      let failures = 0;
      const endpoint = source(spool, {
        replay: true,
        async accept() {
          if (failures++ < 5) throw new RetryError();
          return DROPPED;
        },
      });
      await endpoint.start(async () => undefined);
      for (let index = 0; index < 5; index++) {
        await expectTimer(clock, index, 60_000);
        assert.equal((await files(path)).length, 2);
        assert.equal(failures, index + 1);
        await vi.advanceTimersByTimeAsync(60_000);
      }
      await expectTimer(clock, 5, 5000);
      assert.deepEqual(await files(path), []);
      assert.equal(failures, 7);
    },
  );

  it("quarantines only after five poison failures and does not block a later delivery", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("poison")));
    assert.ok(await spool.append(delivery("healthy", "2025-01-02T00:00:00.000Z")));
    const clock = captureTimers();
    const accept = vi.fn(async (input: Parameters<WebhookSourceOptions["accept"]>[0]) => {
      if (input.deliveryId === "poison") throw new Error(`${SECRET} ${SIGNATURE} ${BODY_CANARY}`);
      return DROPPED;
    });
    const endpoint = source(spool, { replay: true, accept });
    await endpoint.start(async () => undefined);
    for (let index = 0; index < 4; index++) {
      await expectTimer(clock, index, 5000);
      assert.deepEqual(await files(path), [nameFor("poison")]);
      await vi.advanceTimersByTimeAsync(5000);
    }
    await expectTimer(clock, 4, 5000);
    assert.deepEqual(await files(path), []);
    assert.equal(accept.mock.calls.length, 6);
    assert.equal((await fs.readdir(join(path, "quarantine"))).length, 1);
  });

  it("leaves the in-flight and following files in place on stop", async () => {
    const { path, spool } = await fixture();
    assert.ok(await spool.append(delivery("running")));
    assert.ok(await spool.append(delivery("next", "2025-01-02T00:00:00.000Z")));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const accept = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return DROPPED;
    });
    const endpoint = source(spool, { replay: true, accept });
    await endpoint.start(async () => undefined);
    await entered.promise;
    const stopping = endpoint.stop();
    release.resolve();
    await stopping;
    assert.equal(accept.mock.calls.length, 1);
    assert.equal((await files(path)).length, 2);
  });
});

it("reads spool settings with safe positive caps and a default-on switch", () => {
  const directory = join(tmpdir(), "hub-spool-config");
  assert.deepEqual(readWebhookSpoolSettings({ PASEO_HUB_DATA_DIR: directory }), {
    directory,
    enabled: true,
    maxBytes: 64 * 1024 * 1024,
    maxFiles: 2000,
  });
  assert.deepEqual(
    readWebhookSpoolSettings({
      PASEO_HUB_DATA_DIR: directory,
      PASEO_HUB_WEBHOOK_SPOOL: "off",
      PASEO_HUB_WEBHOOK_SPOOL_MAX_BYTES: " 25 ",
      PASEO_HUB_WEBHOOK_SPOOL_MAX_FILES: "4",
    }),
    { directory, enabled: false, maxBytes: 25, maxFiles: 4 },
  );
  assert.throws(
    () => readWebhookSpoolSettings({ PASEO_HUB_WEBHOOK_SPOOL_MAX_FILES: "1.5" }),
    /positive safe integer/u,
  );
  assert.throws(
    () => readWebhookSpoolSettings({ PASEO_HUB_WEBHOOK_SPOOL_MAX_BYTES: "0" }),
    /positive safe integer/u,
  );
});

function captureTimers() {
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const fakeTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = new Proxy(fakeTimeout, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      if (typeof args[1] === "number") delays.push(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  });
  cleanups.push(async () => {
    globalThis.setTimeout = fakeTimeout;
    vi.useRealTimers();
    globalThis.setTimeout = realTimeout;
  });
  return delays;
}

async function expectTimer(clock: number[], index: number, delay: number) {
  await vi.waitFor(() => assert.equal(clock[index], delay));
}

async function fixture(
  options: {
    disk?: SpoolFileSystem;
    enabled?: boolean;
    maxFiles?: number;
    maxBytes?: number;
  } = {},
) {
  const root = await fs.mkdtemp(join(tmpdir(), "hub-webhook-spool-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const settings = {
    directory: root,
    enabled: options.enabled ?? true,
    maxBytes: options.maxBytes ?? 64 * 1024 * 1024,
    maxFiles: options.maxFiles ?? 2000,
  };
  return {
    root,
    path: join(root, "webhook-spool", "github"),
    settings,
    spool: new WebhookSpool(settings, options.disk),
  };
}

async function assertPrivate(path: string, name: string): Promise<void> {
  const mode = async (target: string) => (await fs.stat(target)).mode & 0o777;
  assert.equal(await mode(path), 0o700);
  assert.equal(await mode(join(path, "tmp")), 0o700);
  assert.equal(await mode(join(path, name)), 0o600);
}

function source(spool: WebhookSpool, options: Partial<WebhookSourceOptions> = {}): WebhookEndpoint {
  const unavailable = () => Promise.reject(new DatabaseUnavailableError());
  const endpoint = createWebhookSource(SECRET, {
    accept: unavailable,
    applyLifecycle: unavailable,
    spool,
    ...options,
  });
  cleanups.push(() => endpoint.stop());
  return endpoint;
}

function request(deliveryId: string, signature = SIGNATURE): Request {
  return new Request("http://hub.test/webhook", {
    method: "POST",
    body: BODY,
    headers: {
      "X-GitHub-Delivery": deliveryId,
      "X-GitHub-Event": "push",
      "X-Hub-Signature-256": signature,
      "X-Canary": HEADER_CANARY,
    },
  });
}

function delivery(deliveryId: string, receivedAt = RECEIVED): SpoolDelivery {
  return { deliveryId, eventType: "push", receivedAt, body: BODY, signatureHash: SIGNATURE_HASH };
}

function files(path: string): Promise<string[]> {
  return fs.readdir(path).then((names) => names.filter((name) => name.endsWith(".json")));
}

function nameFor(deliveryId: string): string {
  return `${createHash("sha256").update(deliveryId).digest("hex")}.json`;
}

function accepted(input: Parameters<WebhookSourceOptions["accept"]>[0]): ProviderEventAcceptance {
  return {
    status: "accepted",
    receiptId: "durable-receipt",
    events: [
      {
        providerEventReceiptId: "durable-receipt",
        organizationId: "org",
        projectId: "project",
        configurationRevisionId: "revision",
        deliveryId: input.deliveryId,
        source: input.source,
        receivedAt: input.receivedAt,
        payload: input.payload,
        connectionId: null,
        resourceId: null,
      },
    ],
  };
}
