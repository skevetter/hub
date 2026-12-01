import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { logger } from "../../logger.js";
import type { WebhookSpoolSettings } from "../../runtime-configuration/webhook-spool.js";

export const MAX_WEBHOOK_BYTES = 1_048_576;
const MAX_ENVELOPE_BYTES = MAX_WEBHOOK_BYTES * 6 + 4096;
const TMP_AGE = 10 * 60_000;
const QUARANTINE_AGE = 7 * 24 * 60 * 60_000;
const MAX_QUARANTINE_FILES = 50;
const FINAL_NAME = /^[0-9a-f]{64}\.json$/u;
const HASH = /^[0-9a-f]{64}$/u;

const envelope = z.object({
  v: z.literal(1),
  deliveryId: z.string().min(1).max(128),
  providerApplicationId: z.string().min(1),
  eventType: z.string().min(1).max(128),
  signatureHash: z.string().regex(HASH),
  receivedAt: z.iso.datetime(),
  body: z.string(),
  bodySha256: z.string().regex(HASH),
});
export type SpoolDelivery = Omit<z.infer<typeof envelope>, "v" | "bodySha256">;

export interface SpoolFileSystem extends Pick<
  typeof fs,
  "access" | "link" | "lstat" | "mkdir" | "readFile" | "readdir" | "rename" | "stat" | "unlink"
> {
  open(
    path: string,
    flags: string,
    mode?: number,
  ): Promise<Pick<fs.FileHandle, "close" | "sync" | "writeFile">>;
}

export interface SpoolEntry {
  name: string;
  receivedAt?: string;
}

export class WebhookSpool {
  readonly enabled: boolean;
  private readonly parent: string;
  private readonly path: string;
  private readonly tmp: string;
  private readonly quarantinePath: string;
  private readonly log;
  private initialized = false;
  private lastWarning = Number.NEGATIVE_INFINITY;
  private startup: Promise<void> | undefined;

  constructor(
    private readonly settings: WebhookSpoolSettings,
    private readonly disk: SpoolFileSystem = fs,
    log: Pick<typeof logger, "info" | "warn"> = logger,
  ) {
    this.enabled = settings.enabled;
    this.log = log;
    this.parent = join(settings.directory, "webhook-spool");
    this.path = join(this.parent, "github");
    this.tmp = join(this.path, "tmp");
    this.quarantinePath = join(this.path, "quarantine");
  }

  announce(): Promise<void> {
    return (this.startup ??= this.reportStartup());
  }

  async append(delivery: SpoolDelivery): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      return await withSpoolLock(this.path, () => this.publish(delivery));
    } catch {
      this.warn("SpoolDiskError", delivery);
      return false;
    }
  }

  async entries(): Promise<SpoolEntry[]> {
    const entries: SpoolEntry[] = [];
    for (const name of await this.finalNames()) {
      const delivery = await this.read(name).catch(() => {
        this.warn("SpoolDiskError");
        return null;
      });
      if (delivery === null) continue;
      entries.push({
        name,
        ...(delivery === undefined ? {} : { receivedAt: delivery.receivedAt }),
      });
    }
    return entries.sort((a, b) => (a.receivedAt ?? "").localeCompare(b.receivedAt ?? ""));
  }

  async read(name: string): Promise<SpoolDelivery | undefined> {
    const parsed = await this.readEnvelope(join(this.path, name));
    if (parsed === undefined) return undefined;
    const { v: _version, bodySha256, ...delivery } = parsed;
    if (bodySha256 !== sha256(delivery.body) || finalName(delivery.deliveryId) !== name) {
      return undefined;
    }
    return delivery;
  }

  private async readEnvelope(path: string) {
    const info = await this.disk.lstat(path);
    if (!info.isFile() || info.size > MAX_ENVELOPE_BYTES) return undefined;
    const contents = await this.disk.readFile(path, "utf8");
    const parsed = envelope.safeParse(parseJson(contents));
    return parsed.success ? parsed.data : undefined;
  }

  async remove(name: string, signal?: AbortSignal): Promise<void> {
    await withSpoolLock(this.path, async () => {
      if (signal?.aborted === true) return;
      await this.disk.unlink(join(this.path, name)).catch(ignoreMissing);
      await this.syncDirectory(this.path);
    });
  }

  async quarantine(name: string, signal: AbortSignal, onlyIfCorrupt = false): Promise<boolean> {
    return withSpoolLock(this.path, async () => {
      if (onlyIfCorrupt && (await this.read(name)) !== undefined) return false;
      await this.ensurePrivateDirectory(this.quarantinePath);
      if (signal.aborted) return false;
      const moved = await this.disk
        .rename(join(this.path, name), join(this.quarantinePath, `${Date.now()}-${name}`))
        .then(
          () => true,
          (error: unknown) => {
            ignoreMissing(error);
            return false;
          },
        );
      if (!moved) return false;
      await this.syncDirectory(this.quarantinePath);
      await this.syncDirectory(this.path);
      await this.trimQuarantine();
      return true;
    });
  }

  async maintain(): Promise<void> {
    await withSpoolLock(this.path, async () => {
      for (const name of await this.names(this.tmp)) {
        if (!/^[0-9a-f-]{36}\.tmp$/u.test(name)) continue;
        const path = join(this.tmp, name);
        const info = await this.disk.stat(path);
        if (Date.now() - info.mtimeMs > TMP_AGE) await this.disk.unlink(path);
      }
      await this.trimQuarantine();
    });
  }

  warn(errorClass: "SpoolDiskError" | "SpoolCapacityError", delivery?: SpoolDelivery): void {
    const now = Date.now();
    if (now - this.lastWarning < 60_000) return;
    this.lastWarning = now;
    this.log.warn(
      { ...deliveryIdentity(delivery), errorClass },
      "GitHub webhook spool unavailable",
    );
  }

  private async publish(delivery: SpoolDelivery): Promise<boolean> {
    const name = finalName(delivery.deliveryId);
    const contents = JSON.stringify({ v: 1, ...delivery, bodySha256: sha256(delivery.body) });
    await this.ensurePrivateDirectory(this.parent);
    await this.ensurePrivateDirectory(this.path);
    const names = await this.finalNames();
    const exists = names.includes(name);
    const previous = exists ? await this.read(name) : undefined;
    if (previous === undefined) {
      if (
        !(await this.fits(
          names.filter((file) => file !== name),
          Buffer.byteLength(contents),
        ))
      ) {
        this.warn("SpoolCapacityError", delivery);
        return false;
      }
      if (!(await this.publishFile(name, contents, { exists, delivery }))) return false;
    } else if (previous.providerApplicationId !== delivery.providerApplicationId) {
      return false;
    }
    await this.syncDirectory(this.path);
    if (!this.initialized) {
      await this.syncDirectory(this.parent);
      await this.syncDirectory(this.settings.directory);
      this.initialized = true;
    }
    return true;
  }

  private async publishFile(
    name: string,
    contents: string,
    { exists, delivery }: { exists: boolean; delivery: SpoolDelivery },
  ): Promise<boolean> {
    await this.ensurePrivateDirectory(this.tmp);
    const temporary = join(this.tmp, `${randomUUID()}.tmp`);
    const handle = await this.disk.open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(contents, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (exists) {
        await this.disk.rename(temporary, join(this.path, name));
        return true;
      }
      return await this.linkDelivery(temporary, name, delivery.providerApplicationId);
    } finally {
      await this.disk.unlink(temporary).catch(ignoreMissing);
    }
  }

  private async linkDelivery(temporary: string, name: string, appId: string): Promise<boolean> {
    try {
      await this.disk.link(temporary, join(this.path, name));
      return true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      return (await this.read(name))?.providerApplicationId === appId;
    }
  }

  private async fits(names: string[], bytes: number): Promise<boolean> {
    if (names.length >= this.settings.maxFiles) return false;
    for (const name of names) {
      bytes += (await this.disk.stat(join(this.path, name))).size;
      if (bytes > this.settings.maxBytes) return false;
    }
    return bytes <= this.settings.maxBytes;
  }

  private async trimQuarantine(): Promise<void> {
    const names = (await this.names(this.quarantinePath))
      .filter((name) => /^\d+-[0-9a-f]{64}\.json$/u.test(name))
      .toSorted((a, b) => b.localeCompare(a));
    const now = Date.now();
    let trimmed = false;
    for (const [index, name] of names.entries()) {
      const ageMs = now - Number(name.split("-")[0]);
      const reason = ageMs > QUARANTINE_AGE ? "age" : "count_cap";
      if (reason === "count_cap" && index < MAX_QUARANTINE_FILES) continue;
      await this.trimEntry(name, { ageMs, reason });
      trimmed = true;
    }
    if (trimmed) await this.syncDirectory(this.quarantinePath);
  }

  private async trimEntry(name: string, { ageMs, reason }: { ageMs: number; reason: string }) {
    const path = join(this.quarantinePath, name);
    const delivery = await this.readEnvelope(path).catch(() => undefined);
    await this.disk.unlink(path);
    const fields =
      delivery === undefined
        ? { ageMs, reason: "unreadable" }
        : {
            ...deliveryIdentity(delivery),
            reason,
          };
    this.log.warn(fields, "GitHub webhook removed from quarantine");
  }

  private async ensurePrivateDirectory(path: string): Promise<void> {
    await this.disk.mkdir(path, { mode: 0o700 }).catch(ignoreExists);
    const info = await this.disk.lstat(path);
    if (!isPrivateDirectory(info)) throw new Error("spool directory is not private");
  }

  private async syncDirectory(path: string): Promise<void> {
    const handle = await this.disk.open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async reportStartup(): Promise<void> {
    const reason = this.enabled ? await this.directoryProblem() : "setting";
    this.log.info({ enabled: reason === undefined, reason }, "GitHub webhook spool startup");
  }

  private async directoryProblem(): Promise<string | undefined> {
    try {
      const info = await this.disk.stat(this.settings.directory);
      if (!info.isDirectory()) return "directory_not_writable";
      await this.disk.access(this.settings.directory, constants.W_OK | constants.X_OK);
    } catch (error) {
      return errorCode(error) === "ENOENT" ? "directory_missing" : "directory_not_writable";
    }
    for (const path of [this.parent, this.path, this.tmp]) {
      try {
        if (!isPrivateDirectory(await this.disk.lstat(path))) return "directory_not_writable";
        await this.disk.access(path, constants.W_OK | constants.X_OK);
      } catch (error) {
        return errorCode(error) === "ENOENT" ? undefined : "directory_not_writable";
      }
    }
    return undefined;
  }

  private async finalNames(): Promise<string[]> {
    return (await this.names(this.path)).filter((name) => FINAL_NAME.test(name));
  }

  private async names(path: string): Promise<string[]> {
    try {
      if (!isPrivateDirectory(await this.disk.lstat(path))) {
        throw new Error("spool directory is not private");
      }
      return await this.disk.readdir(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }
}

const spoolLocks = new Map<string, Promise<unknown>>();

async function withSpoolLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = spoolLocks.get(path);
  const current = Promise.resolve(previous)
    .catch(() => undefined)
    .then(action);
  spoolLocks.set(path, current);
  try {
    return await current;
  } finally {
    if (spoolLocks.get(path) === current) spoolLocks.delete(path);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function finalName(deliveryId: string): string {
  return `${sha256(deliveryId)}.json`;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function ignoreExists(error: unknown): void {
  if (errorCode(error) !== "EEXIST") throw error;
}

function ignoreMissing(error: unknown): void {
  if (errorCode(error) !== "ENOENT") throw error;
}

function isPrivateDirectory(stats: Stats): boolean {
  return stats.isDirectory() && (stats.mode & 0o777) === 0o700;
}

export function deliveryIdentity(delivery?: SpoolDelivery) {
  return delivery === undefined
    ? {}
    : { deliveryId: delivery.deliveryId, eventType: delivery.eventType };
}
