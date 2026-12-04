import { isSpoolableDatabaseError } from "../../db/errors.js";
import { logger } from "../../logger.js";
import {
  deliveryIdentity,
  type SpoolDelivery,
  type SpoolEntry,
  type WebhookSpool,
} from "./webhook-spool.js";

export class ProviderSourceNotAcceptingError extends Error {
  constructor() {
    super("provider source was retired");
    this.name = "ProviderSourceNotAcceptingError";
  }
}

const POLL_INTERVAL = 5_000;
const RETRY_INTERVAL = 60_000;
const MAX_ATTEMPTS = 5;
const FAILURE_INTERVAL = 60_000;

interface ReplayOptions {
  providerApplicationId: string;
  assertReady(): void;
  intake(delivery: SpoolDelivery): Promise<void>;
}

export class WebhookReplayer {
  private readonly failures = new Map<string, { count: number; at: number }>();
  private readonly lastWarning = new Map<string, number>();
  private controller: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly spool: WebhookSpool,
    private readonly options: ReplayOptions,
    private readonly log: Pick<typeof logger, "info" | "warn"> = logger,
  ) {}

  start(): void {
    if (!this.spool.enabled || this.controller !== undefined) return;
    this.controller = new AbortController();
    this.run(this.controller.signal);
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    clearTimeout(this.timer);
    await this.running;
    this.controller = undefined;
  }

  private run(signal: AbortSignal): void {
    this.running = this.scheduleNextPass(signal);
  }

  private async scheduleNextPass(signal: AbortSignal): Promise<void> {
    const delay = await this.pass(signal).catch(() => {
      this.spool.warn("SpoolDiskError");
      return POLL_INTERVAL;
    });
    if (!signal.aborted) this.timer = setTimeout(() => this.run(signal), delay).unref();
  }

  private async pass(signal: AbortSignal): Promise<number> {
    await this.spool.maintain().catch(() => this.spool.warn("SpoolDiskError"));
    const entries = await this.spool.entries();
    if (entries.length > 0) {
      this.log.info({ count: entries.length }, "GitHub webhook spool depth");
    }
    for (const entry of entries) {
      if (signal.aborted) break;
      const result = await this.replay(entry, signal).catch(() => {
        this.spool.warn("SpoolDiskError");
      });
      if (result === "retry") return RETRY_INTERVAL;
    }
    return POLL_INTERVAL;
  }

  private async replay(entry: SpoolEntry, signal: AbortSignal): Promise<"retry" | void> {
    const delivery = entry.receivedAt === undefined ? undefined : await this.spool.read(entry.name);
    if (signal.aborted) return;
    try {
      this.options.assertReady();
    } catch (error) {
      if (!(error instanceof ProviderSourceNotAcceptingError)) throw error;
      this.warnReplay(error.name, delivery);
      return "retry";
    }
    if (delivery === undefined) {
      await this.quarantine(entry.name, signal, "CorruptSpoolFile");
      return;
    }
    if (delivery.providerApplicationId !== this.options.providerApplicationId) {
      if (await this.spool.quarantine(entry.name, signal)) {
        this.failures.delete(entry.name);
        this.warnReplay("ProviderApplicationMismatch", delivery);
      }
      return;
    }
    try {
      await this.options.intake(delivery);
    } catch (error) {
      return this.recordFailure(entry.name, { delivery, error, signal });
    }
    this.failures.delete(entry.name);
    if (!signal.aborted) await this.spool.remove(entry.name, signal);
  }

  private async recordFailure(
    name: string,
    { delivery, error, signal }: { delivery: SpoolDelivery; error: unknown; signal: AbortSignal },
  ): Promise<"retry" | void> {
    const errorClass = replayErrorName(error);
    this.warnReplay(errorClass, delivery);
    if (isSpoolableDatabaseError(error) || error instanceof ProviderSourceNotAcceptingError) {
      return "retry";
    }
    const now = Date.now();
    const previous = this.failures.get(name);
    if (previous !== undefined && now - previous.at < FAILURE_INTERVAL) return;
    const count = (previous?.count ?? 0) + 1;
    this.failures.set(name, { count, at: now });
    if (!signal.aborted && count >= MAX_ATTEMPTS) {
      await this.quarantine(name, signal, errorClass, delivery);
    }
  }

  private async quarantine(
    name: string,
    signal: AbortSignal,
    errorClass: string,
    delivery?: SpoolDelivery,
  ): Promise<void> {
    if (!(await this.spool.quarantine(name, signal, delivery === undefined))) return;
    this.failures.delete(name);
    this.log.warn({ ...deliveryIdentity(delivery), errorClass }, "GitHub webhook quarantined");
  }

  private warnReplay(errorClass: string, delivery?: SpoolDelivery): void {
    const now = Date.now();
    for (const [name, at] of this.lastWarning) {
      if (now - at >= FAILURE_INTERVAL) this.lastWarning.delete(name);
    }
    if (this.lastWarning.has(errorClass)) return;
    this.lastWarning.set(errorClass, now);
    this.log.warn({ ...deliveryIdentity(delivery), errorClass }, "GitHub webhook replay deferred");
  }
}

function replayErrorName(error: unknown): string {
  if (!(error instanceof Error)) return "NonErrorThrown";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "Error";
}
