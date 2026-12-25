import type { AcceptedTriggerRunRecord, ProviderEventReceiptRecord } from "../db/types.js";
import type { RunTimelineBus } from "../run-timeline/bus.js";
import { CredentialBackoff } from "./backoff.js";
import { MessageSchedule } from "./schedule.js";
import type { RunProgressSettings } from "./settings.js";
import {
  progressClock,
  type ProgressClock,
  type ProgressProvider,
  type ProgressStore,
} from "./types.js";
import {
  MessageWriter,
  SWEEP_MS,
  type LateWriteObservers,
  type MessageScope,
  repairAt,
} from "./writer.js";
import { sourceDestination } from "../held-replies/source.js";
import { testOf } from "../reruns/delivery.js";

export type { ProgressProvider } from "./types.js";

const BATCH_SIZE = 500;

function recordHeldProgress(database: ProgressStore, run: AcceptedTriggerRunRecord) {
  return database.heldReplies.record({
    organizationId: run.organizationId,
    runId: run.id,
    kind: "progress",
    dedupeKey: "progress",
    destination: sourceDestination(run.triggerContext),
    body: "A progress comment, edited as the run works",
  });
}

interface ProgressReporterOptions {
  database: ProgressStore;
  bus: RunTimelineBus;
  providers: readonly ProgressProvider[] | (() => readonly ProgressProvider[]);
  settings: Pick<RunProgressSettings, "minEditSeconds" | "maxEdits" | "retentionDays">;
  clock?: ProgressClock;
  lateWrites?: LateWriteObservers | undefined;
  random?: () => number;
  publicBaseUrl?: string | undefined;
  reportFailure?: (code: string, scope?: MessageScope) => void;
}

export class ProgressReporter {
  private readonly options: Pick<ProgressReporterOptions, "database" | "bus" | "reportFailure">;
  private readonly clock: ProgressClock;
  private readonly providers: () => ReadonlyMap<ProgressProvider["name"], ProgressProvider>;
  private readonly schedule: MessageSchedule;
  private readonly shutdown = new AbortController();
  private cancelSweep: (() => void) | undefined;
  private started = false;
  private sweeping = false;
  private restored = false;

  constructor(options: ProgressReporterOptions) {
    const { database, bus, providers, reportFailure } = options;
    this.options = { database, bus, ...(reportFailure === undefined ? {} : { reportFailure }) };
    this.clock = options.clock ?? progressClock;
    const { minEditSeconds, maxEdits, retentionDays } = options.settings;
    if (typeof providers === "function") {
      this.providers = () => indexProviders(providers());
    } else {
      const registered = indexProviders(providers);
      this.providers = () => registered;
    }
    const report = (code: string, scope: MessageScope) => this.report(code, scope);
    const writer = new MessageWriter({
      database,
      settings: { minEditSeconds, maxEdits, retentionDays },
      publicBaseUrl: options.publicBaseUrl,
      lateWrites: options.lateWrites,
      clock: this.clock,
      backoff: new CredentialBackoff(options.random),
      report,
      signal: this.shutdown.signal,
    });
    this.schedule = new MessageSchedule({
      database,
      writer,
      providerFor: (name) => this.providers().get(name),
      clock: this.clock,
      settings: { minEditSeconds, maxEdits },
      report,
    });
  }

  start(): void {
    if (this.started || this.shutdown.signal.aborted) return;
    this.started = true;
    this.schedule.start(this.options.bus);
    if (this.providers().size > 0) void this.restore();
    this.armSweep(0);
  }

  stop(): void {
    this.shutdown.abort();
    this.cancelSweep?.();
    this.schedule.stop();
  }

  request(run: AcceptedTriggerRunRecord): void {
    if (this.shutdown.signal.aborted) return;
    queueMicrotask(() => {
      if (!this.shutdown.signal.aborted) void this.optIn(run);
    });
  }

  private async optIn(run: AcceptedTriggerRunRecord): Promise<void> {
    const scope = { organizationId: run.organizationId, triggerRunId: run.id };
    try {
      const { database } = this.options;
      const receipt = await database.findProviderEventReceiptById(
        run.providerEventReceiptId,
        "metadata",
      );
      if (
        this.shutdown.signal.aborted ||
        receipt?.organizationId !== run.organizationId ||
        receipt.payloadExpiryState != null
      )
        return;
      const name = progressProviderName(receipt);
      if (name === undefined || !this.providers().has(name)) return;
      if (testOf(receipt.deliveryId)?.held === true) await recordHeldProgress(database, run);
      else await this.openMessage(scope, name);
    } catch {
      this.report("opt_in_failed", scope);
    }
  }

  private async openMessage(
    scope: MessageScope,
    provider: NonNullable<ReturnType<typeof progressProviderName>>,
  ): Promise<void> {
    const now = this.clock.now();
    const row = await this.options.database.insertRunProgressMessageIfAbsent({
      ...scope,
      provider,
      now: new Date(now),
    });
    if (row !== undefined) this.schedule.track(row, this.clock.now());
  }

  private async restore(): Promise<void> {
    this.restored = true;
    try {
      let afterRunId: string | null = null;
      while (!this.shutdown.signal.aborted) {
        const batch = await this.options.database.listOpenRunProgressMessages(
          afterRunId,
          BATCH_SIZE,
        );
        for (const row of batch) {
          const wakeAt = row.state === "pending" ? this.clock.now() : row.retryAt?.getTime();
          this.schedule.track(row, wakeAt);
        }
        if (batch.length < BATCH_SIZE) break;
        const last = batch.at(-1);
        if (last === undefined)
          throw new TypeError("Cannot read properties of undefined (reading 'triggerRunId')");
        afterRunId = last.triggerRunId;
      }
    } catch {
      this.report("startup_read_failed");
    }
  }

  private armSweep(delay: number): void {
    this.cancelSweep = this.clock.timer(() => {
      this.cancelSweep = undefined;
      this.armSweep(SWEEP_MS);
      void this.sweep();
    }, delay);
  }

  private async sweep(): Promise<void> {
    if (this.sweeping || this.shutdown.signal.aborted) return;
    this.sweeping = true;
    try {
      if (this.providers().size === 0) return;
      if (!this.restored) await this.restore();
      if (this.shutdown.signal.aborted) return;
      const now = this.clock.now();
      const rows = await this.options.database.listRunProgressMessagesToFinish(
        new Date(now),
        BATCH_SIZE,
        new Date(now + SWEEP_MS),
      );
      for (const row of rows)
        this.schedule.track(row, row.state === "finished" ? repairAt(row) : now);
    } catch {
      this.report("sweep_failed");
    } finally {
      this.sweeping = false;
    }
  }

  private report(code: string, scope?: MessageScope): void {
    if (this.shutdown.signal.aborted) return;
    try {
      this.options.reportFailure?.(code, scope);
    } catch {}
  }
}

function progressProviderName(
  receipt: ProviderEventReceiptRecord,
): ProgressProvider["name"] | undefined {
  const name = receipt.provider === "github_notification" ? "github" : receipt.provider;
  return name === "github" || name === "linear" || name === "slack" ? name : undefined;
}

function indexProviders(providers: readonly ProgressProvider[]) {
  const indexed = new Map(providers.map((provider) => [provider.name, provider]));
  if (indexed.size !== providers.length)
    throw new Error("Duplicate progress provider registration");
  return indexed;
}
