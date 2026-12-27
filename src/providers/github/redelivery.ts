import { z } from "zod";
import type { Database } from "../../db/types.js";
import { logger } from "../../logger.js";
import { GITHUB_RECEIVED_EVENT_NAMES } from "../../triggers/github/classification.js";
import type { ProviderConnectionRegistration } from "../registration.js";
import {
  createGitHubDeliveriesApi,
  type GitHubDeliveriesApi,
  type GitHubDelivery,
} from "./deliveries-client.js";

/** How old an event may be and still be asked for, so a long outage cannot replay days of work. */
const WINDOW_MS = 24 * 60 * 60_000;
const INTERVAL_MS = 10 * 60_000;
const FIRST_PASS_MS = 60_000;
/** A delivery this fresh may still be on its way in. */
const SETTLING_MS = 60_000;
const PASS_CAP = 50;
const DAILY_CAP = 200;
const ATTEMPT_CAP = 3;
const PAGE_CAP = 100;

const EVENTS = new Set<string>([
  ...GITHUB_RECEIVED_EVENT_NAMES.map((name) => name.replace("github.", "")),
  "installation",
  "installation_repositories",
]);

export interface MissedEventNote {
  recovered: number;
  failed: number;
  at: string;
}

interface Outcome {
  installationId: number | null;
  state: "asked" | "recovered" | "failed";
  at: number;
}

interface RedeliveryOptions {
  api: GitHubDeliveriesApi;
  database: Pick<Database, "withAdvisoryLock"> & {
    findProviderEventReceiptByDeliveryId(deliveryId: string): Promise<unknown>;
  };
  appId: string;
  now?: () => number;
  log?: Pick<typeof logger, "info" | "warn">;
}

/**
 * GitHub does not send a failed webhook again by itself, so Hub asks for those it never got. A
 * redelivery keeps its delivery id, and intake drops an id it already holds.
 */
export class MissedEventRecovery {
  private readonly outcomes = new Map<string, Outcome>();
  private requested: number[] = [];
  private controller: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly log: Pick<typeof logger, "info" | "warn">;

  constructor(private readonly options: RedeliveryOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? logger;
  }

  start(): void {
    if (this.controller !== undefined) return;
    this.controller = new AbortController();
    this.schedule(FIRST_PASS_MS, this.controller.signal);
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    clearTimeout(this.timer);
    await this.running;
    this.controller = undefined;
  }

  /** One look at GitHub's delivery log. A failure is logged and left for the next pass. */
  async pass(signal?: AbortSignal): Promise<void> {
    const { database, appId } = this.options;
    try {
      await database.withAdvisoryLock(`github-redelivery:${appId}`, async () => {
        this.forget();
        const missed = await this.findMissed(await this.recentDeliveries(signal));
        await this.ask(missed, signal);
      });
    } catch (error) {
      this.log.warn({ err: error }, "could not check GitHub for missed webhooks");
    }
  }

  /** What happened lately to the events of these installations; undefined when nothing did. */
  note(installationIds: ReadonlySet<number>): MissedEventNote | undefined {
    this.forget();
    const settled = [...this.outcomes.values()].filter(
      ({ installationId, state }) =>
        state !== "asked" && installationId !== null && installationIds.has(installationId),
    );
    if (settled.length === 0) return undefined;
    const recovered = settled.filter(({ state }) => state === "recovered").length;
    return {
      recovered,
      failed: settled.length - recovered,
      at: new Date(Math.max(...settled.map(({ at }) => at))).toISOString(),
    };
  }

  private schedule(delay: number, signal: AbortSignal): void {
    this.timer = setTimeout(() => {
      this.running = this.passAndSchedule(signal);
    }, delay).unref();
  }

  private async passAndSchedule(signal: AbortSignal): Promise<void> {
    await this.pass(signal);
    if (!signal.aborted) this.schedule(INTERVAL_MS, signal);
  }

  /** Every attempt inside the window, grouped by the event it carried. */
  private async recentDeliveries(signal?: AbortSignal): Promise<GitHubDelivery[][]> {
    const since = this.now() - WINDOW_MS;
    const events = new Map<string, GitHubDelivery[]>();
    let cursor: string | undefined;
    for (let page = 0; page < PAGE_CAP; page += 1) {
      const listed = await this.options.api.list(cursor, signal);
      for (const delivery of listed.deliveries) {
        if (delivery.deliveredAt.getTime() < since || !EVENTS.has(delivery.event)) continue;
        const attempts = events.get(delivery.guid);
        if (attempts === undefined) events.set(delivery.guid, [delivery]);
        else attempts.push(delivery);
      }
      const oldest = listed.deliveries.at(-1);
      if (oldest === undefined || oldest.deliveredAt.getTime() < since) break;
      cursor = listed.cursor;
      if (cursor === undefined) break;
    }
    return [...events.values()];
  }

  /** The newest attempt of each event Hub never received and may still ask for. */
  private async findMissed(events: readonly GitHubDelivery[][]): Promise<GitHubDelivery[]> {
    const missed: GitHubDelivery[] = [];
    for (const attempts of events) {
      const [latest] = attempts;
      if (latest === undefined) continue;
      if (await this.received(latest.guid, attempts)) {
        this.settle(latest.guid, "recovered");
      } else if (this.mayAsk(latest, attempts)) {
        missed.push(latest);
      }
    }
    return missed;
  }

  private async received(guid: string, attempts: readonly GitHubDelivery[]): Promise<boolean> {
    if (attempts.some(({ statusCode }) => statusCode >= 200 && statusCode < 300)) return true;
    return (await this.options.database.findProviderEventReceiptByDeliveryId(guid)) !== undefined;
  }

  private mayAsk(latest: GitHubDelivery, attempts: readonly GitHubDelivery[]): boolean {
    // Without its first attempt the event is older than the window.
    if (attempts.every(({ redelivery }) => redelivery)) return false;
    if (latest.deliveredAt.getTime() > this.now() - SETTLING_MS) return false;
    if (attempts.length < ATTEMPT_CAP) return true;
    this.giveUp(latest);
    return false;
  }

  /** The newest events win the budget, and are asked for in the order they happened. */
  private async ask(missed: GitHubDelivery[], signal?: AbortSignal): Promise<void> {
    const budget = Math.max(0, Math.min(PASS_CAP, DAILY_CAP - this.requested.length));
    const newestFirst = missed.toSorted(
      (left, right) => right.deliveredAt.getTime() - left.deliveredAt.getTime(),
    );
    if (newestFirst.length > budget) {
      this.log.warn(
        { missed: newestFirst.length, asking: budget },
        "more GitHub webhooks were missed than Hub asks for at once",
      );
    }
    for (const delivery of newestFirst.slice(0, budget).toReversed()) {
      if (signal?.aborted === true) return;
      await this.redeliver(delivery, signal);
    }
  }

  private async redeliver(delivery: GitHubDelivery, signal?: AbortSignal): Promise<void> {
    const { guid, event, installationId } = delivery;
    this.requested.push(this.now());
    try {
      await this.options.api.redeliver(delivery.id, signal);
    } catch (error) {
      this.log.warn({ err: error, deliveryId: guid, event }, "could not ask for a missed webhook");
      return;
    }
    this.outcomes.set(guid, { installationId, state: "asked", at: this.now() });
    this.log.info({ deliveryId: guid, event }, "asked GitHub for a missed webhook");
  }

  private settle(guid: string, state: "recovered"): void {
    const outcome = this.outcomes.get(guid);
    if (outcome === undefined || outcome.state === state) return;
    this.outcomes.set(guid, { ...outcome, state, at: this.now() });
    this.log.info({ deliveryId: guid }, "recovered a missed webhook");
  }

  private giveUp({ guid, event, installationId }: GitHubDelivery): void {
    if (this.outcomes.get(guid)?.state === "failed") return;
    this.outcomes.set(guid, { installationId, state: "failed", at: this.now() });
    this.log.warn({ deliveryId: guid, event }, "gave up on a missed webhook");
  }

  private forget(): void {
    const since = this.now() - WINDOW_MS;
    this.requested = this.requested.filter((at) => at >= since);
    for (const [guid, { at }] of this.outcomes) if (at < since) this.outcomes.delete(guid);
  }
}

export function createMissedEventRecovery(
  database: RedeliveryOptions["database"],
  app: { appId: string; privateKey: string },
  request?: typeof fetch,
): MissedEventRecovery {
  return new MissedEventRecovery({
    api: createGitHubDeliveriesApi({ ...app, fetch: request }),
    database,
    appId: app.appId,
  });
}

const StatusSchema = z.record(z.string(), z.unknown());

/** Adds what was recovered for an organization's own installations to its GitHub status. */
export function withRecoveryNote(
  connection: ProviderConnectionRegistration,
  recovery: MissedEventRecovery,
): ProviderConnectionRegistration {
  return {
    ...connection,
    status(connections) {
      const status = StatusSchema.parse(connection.status(connections));
      const note = recovery.note(
        new Set(connections.github.map(({ installationId }) => installationId)),
      );
      return note === undefined ? status : { ...status, recovery: note };
    },
  };
}
