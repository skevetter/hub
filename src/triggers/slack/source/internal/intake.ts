import type { DurableProviderEvent, ProviderEventAcceptance } from "../../../../db/types.js";
import { logProviderEventIntake } from "../../../audit.js";
import type { ProviderEventDropReasonCode } from "../../../drop-reason.js";
import type { TriggerHandler } from "../../../index.js";
import { normalizeSlackEvent, SlackEventCallbackSchema } from "../../events.js";

export interface SlackEventIntakeOptions {
  appId: string;
  accept(input: {
    teamId: string;
    deliveryId: string;
    signatureHash: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
    dropReason?: ProviderEventDropReasonCode;
  }): Promise<ProviderEventAcceptance>;
}

export class SlackEventIntakeValidationError extends Error {
  override name = "SlackEventIntakeValidationError";
}

/** Transport-blind durable handoff for Slack Events API callbacks. */
export async function intakeSlackEvent(
  payload: unknown,
  signatureHash: string,
  handlers: ReadonlySet<TriggerHandler>,
  options: SlackEventIntakeOptions,
): Promise<void> {
  const events = await acceptSlackEvent(payload, signatureHash, handlers, options);
  await startSlackDispatch(events, handlers).result;
}

/** The durable half of intake. Resolves with the events to dispatch, none for a duplicate or drop. */
export async function acceptSlackEvent(
  payload: unknown,
  signatureHash: string,
  handlers: ReadonlySet<TriggerHandler>,
  options: SlackEventIntakeOptions,
): Promise<DurableProviderEvent[]> {
  const callback = SlackEventCallbackSchema.safeParse(payload);
  if (!callback.success) throw new SlackEventIntakeValidationError();
  if (callback.data.api_app_id !== options.appId) {
    throw new SlackEventIntakeValidationError();
  }
  const normalizedEvent = normalizeSlackEvent(callback.data);
  if (normalizedEvent === undefined) return [];

  const deliveryId = `slack-${normalizedEvent.id}`;
  const acceptance = await options.accept({
    teamId: normalizedEvent.teamId,
    deliveryId,
    signatureHash,
    source: "slack.mention",
    payload: normalizedEvent,
    receivedAt: new Date(normalizedEvent.eventTime * 1_000),
    ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" } : {}),
  });
  logProviderEventIntake({
    provider: "slack",
    source: "slack.mention",
    deliveryId,
    resourceId: normalizedEvent.teamId,
    acceptance,
  });
  return acceptance.status === "accepted" ? acceptance.events : [];
}

export interface SlackDispatch {
  /** Rejects as soon as one handler fails, and resolves when every handler succeeded. */
  result: Promise<void>;
  /** Resolves only when every handler has finished, whether it succeeded or failed. Never rejects. */
  allSettled: Promise<void>;
}

/** Starts every handler for every accepted event. `onSettled` fires as each event finishes. */
export function startSlackDispatch(
  events: readonly DurableProviderEvent[],
  handlers: ReadonlySet<TriggerHandler>,
  onSettled?: (event: DurableProviderEvent) => void,
): SlackDispatch {
  const runs = events.map((event) => {
    const calls = Array.from(handlers, (handler) => invokeHandler(handler, event));
    const done = Promise.all(calls).then(() => onSettled?.(event));
    return { calls, done };
  });
  return {
    result: Promise.all(runs.map((run) => run.done)).then(() => undefined),
    allSettled: Promise.allSettled(runs.flatMap((run) => run.calls)).then(() => undefined),
  };
}

function invokeHandler(handler: TriggerHandler, event: DurableProviderEvent): Promise<unknown> {
  return new Promise((resolve) => {
    resolve(handler(event));
  });
}
