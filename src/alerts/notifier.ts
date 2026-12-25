import { classifyFailure, reportFailure } from "../failures/index.js";
import {
  MAX_TERMINAL_NOTIFICATION_ATTEMPTS,
  nextTerminalNotificationAttempt,
} from "../workflows/terminal-notification-retry.js";
import { alertMessage } from "./message.js";
import type { SendAlert } from "./send.js";
import type { AlertDelivery, AlertStore, DueSummary } from "./store.js";
import { nextSummaryAt } from "./summary.js";

const INTERVAL_MS = 15_000;
const LEASE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Soon enough to answer before the run fails for waiting. */
const PERMISSION_ALERT_MS = 30_000;
/** Long enough that a daemon restart or a Hub deploy sends nothing. */
export const DAEMON_OFFLINE_ALERT_MS = 5 * 60_000;
/** A Hub which was down at the time still sends, unless it comes back later than this. */
const SUMMARY_LATE_MS = 6 * 60 * 60_000;
const RETENTION_MS = 30 * DAY_MS;
const MAX_PER_CYCLE = 50;
const MAX_ERROR_LENGTH = 300;

export class AlertNotifier {
  private timer: NodeJS.Timeout | undefined;
  private cycle: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly options: {
      store: AlertStore;
      send: SendAlert;
      baseUrl: string | undefined;
      now?: () => Date;
    },
  ) {}

  start(): void {
    this.stopped = false;
    this.timer ??= setInterval(() => this.tick(), INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.cycle;
  }

  private tick(): void {
    if (this.cycle !== undefined) return;
    this.cycle = this.runOnce()
      .catch((error: unknown) => {
        reportFailure(error, { operation: "alerts.cycle", component: "alerts" });
      })
      .finally(() => {
        this.cycle = undefined;
      });
  }

  async runOnce(): Promise<void> {
    const { store } = this.options;
    const now = this.now();
    const ago = (ms: number) => new Date(now.getTime() - ms);
    await store.enqueue({
      since: ago(DAY_MS),
      permissionBefore: ago(PERMISSION_ALERT_MS),
      offlineBefore: ago(DAEMON_OFFLINE_ALERT_MS),
    });
    for (const due of await store.dueSummaries(now)) await this.queueSummary(due, now);
    for (let sent = 0; sent < MAX_PER_CYCLE && !this.stopped; sent += 1) {
      const delivery = await store.claim(this.now(), LEASE_MS);
      if (delivery === undefined) break;
      await this.deliver(delivery);
    }
    await store.prune(ago(RETENTION_MS));
  }

  private async queueSummary(due: DueSummary, now: Date): Promise<void> {
    const { store } = this.options;
    try {
      const late = now.getTime() - due.dueAt.getTime() > SUMMARY_LATE_MS;
      await store.claimSummary(
        due,
        nextSummaryAt(due.settings, now),
        late ? undefined : await store.readSummary(due.organizationId, now),
      );
    } catch (error) {
      // One organization's summary does not hold up the others, or the alerts behind them.
      reportFailure(error, {
        operation: "alerts.summary",
        component: "alerts",
        organizationId: due.organizationId,
      });
    }
  }

  private async deliver(delivery: AlertDelivery): Promise<void> {
    const { store } = this.options;
    const { attempts, destination, subject, organizationId } = delivery;
    if (destination === undefined) {
      await store.markAbandoned(delivery, null, this.now());
      return;
    }
    if (attempts > MAX_TERMINAL_NOTIFICATION_ATTEMPTS) {
      await store.markAbandoned(delivery, "Gave up after repeated attempts", this.now());
      return;
    }
    try {
      await this.options.send({
        organizationId,
        destination,
        subject,
        message: alertMessage(subject, this.options.baseUrl),
      });
    } catch (error) {
      await this.settleFailure(delivery, error);
      return;
    }
    await store.markDelivered(delivery, this.now());
  }

  private async settleFailure(delivery: AlertDelivery, error: unknown): Promise<void> {
    const { store } = this.options;
    const { attempts, organizationId } = delivery;
    const now = this.now();
    const message = alertErrorMessage(error);
    const next = nextTerminalNotificationAttempt(error, attempts, now);
    // The error may carry the webhook address, so only its short message is logged.
    reportFailure(
      new Error(message),
      {
        operation: next.abandon ? "alerts.abandon" : "alerts.deliver",
        component: "alerts",
        organizationId,
      },
      { kind: classifyFailure(error) },
    );
    if (next.abandon) await store.markAbandoned(delivery, message, now);
    else await store.markRetry(delivery, { at: next.retryAt, error: message }, now);
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

export function alertErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "The alert could not be sent";
  return message.replace(/https?:\/\/\S+/gu, "[address]").slice(0, MAX_ERROR_LENGTH);
}
