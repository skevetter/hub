import { isDatabaseUnavailableError } from "../../db/errors.js";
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

export class WebhookReplayer {
  private readonly failures = new Map<string, number>();
  private controller: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly spool: WebhookSpool,
    private readonly intake: (delivery: SpoolDelivery) => Promise<void>,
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
    await this.spool.maintain();
    const entries = await this.spool.entries();
    if (entries.length > 0) {
      this.log.info({ count: entries.length }, "GitHub webhook spool depth");
    }
    for (const entry of entries) {
      if (signal.aborted) break;
      if ((await this.replay(entry, signal)) === "retry") return RETRY_INTERVAL;
    }
    return POLL_INTERVAL;
  }

  private async replay(entry: SpoolEntry, signal: AbortSignal): Promise<"retry" | void> {
    const delivery = entry.receivedAt === undefined ? undefined : await this.spool.read(entry.name);
    if (signal.aborted) return;
    if (delivery === undefined) {
      await this.quarantine(entry.name, "CorruptSpoolFile");
      return;
    }
    try {
      await this.intake(delivery);
    } catch (error) {
      return this.recordFailure(entry.name, { delivery, error, signal });
    }
    this.failures.delete(entry.name);
    if (!signal.aborted) await this.spool.remove(entry.name);
  }

  private async recordFailure(
    name: string,
    { delivery, error, signal }: { delivery: SpoolDelivery; error: unknown; signal: AbortSignal },
  ): Promise<"retry" | void> {
    if (isDatabaseUnavailableError(error) || error instanceof ProviderSourceNotAcceptingError) {
      return "retry";
    }
    const count = (this.failures.get(name) ?? 0) + 1;
    this.failures.set(name, count);
    if (!signal.aborted && count >= MAX_ATTEMPTS) {
      await this.quarantine(name, "SpoolIntakeError", delivery);
    }
  }

  private async quarantine(
    name: string,
    errorClass: string,
    delivery?: SpoolDelivery,
  ): Promise<void> {
    await this.spool.quarantine(name);
    this.failures.delete(name);
    this.log.warn({ ...deliveryIdentity(delivery), errorClass }, "GitHub webhook quarantined");
  }
}
