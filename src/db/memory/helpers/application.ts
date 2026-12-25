import type { parseCompiledHubConfig } from "../../../config/compiler.js";
import {
  refused,
  replayCommand,
  stateEvent,
  type AcceptCommandInput,
  type AcceptCommandResult,
  type SetParticipantInput,
} from "../../../interactive-sessions/store.js";
import type {
  SessionCommandRecord,
  SessionRecord,
  SessionWithParticipants,
} from "../../../interactive-sessions/types.js";
import type {
  AttachmentProvider,
  CliAuthorizationRecord,
  MigrateProjectTriggerInput,
  OrganizationEntitlementsRecord,
  OrganizationTriggerRoute,
  TriggerListKey,
  TriggerRunRecord,
} from "../../types.js";

export interface MemoryTriggerMigrationPlan {
  candidate: MigrateProjectTriggerInput;
  configuration: ReturnType<typeof parseCompiledHubConfig>;
  routes: OrganizationTriggerRoute[];
}

export function runtimeTriggerRoutes(
  routes: readonly OrganizationTriggerRoute[],
  configuration: ReturnType<typeof parseCompiledHubConfig>,
  fallbackName: string,
) {
  return routes.map((route) => ({
    provider: route.provider,
    connectionId: route.connectionId,
    resourceId: route.resourceId,
    triggerName:
      configuration.triggers.find(({ on }) => on === route.configuredEventName)?.name ??
      configuration.triggers[0]?.name ??
      fallbackName,
  }));
}

export function compareTriggerListKeys(left: TriggerListKey, right: TriggerListKey): number {
  if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
  if (left.name !== right.name)
    return Buffer.compare(Buffer.from(left.name), Buffer.from(right.name));
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export function usageKey(organizationId: string, meter: string, periodStart: Date): string {
  return `${organizationId}:${meter}:${periodStart.toISOString()}`;
}

/** Audit before/after snapshot carrying plan provenance, mirroring the Postgres store. */
export function entitlementSnapshot(record: OrganizationEntitlementsRecord): unknown {
  return {
    granted: record.granted,
    overrides: record.overrides,
    planId: record.planId,
    planVersion: record.planVersion,
  };
}

export function replaySessionCommand(
  session: SessionRecord,
  command: SessionCommandRecord,
  hash: string,
  input: AcceptCommandInput,
): AcceptCommandResult {
  return command.requestHash === hash
    ? {
        status: "replayed",
        ...structuredClone({ session, command: replayCommand(command, input.bodyCutoff) }),
      }
    : refused("idempotency_conflict");
}

export function commandLeaseActive(command: SessionCommandRecord, leaseNow: Date) {
  return (
    command.status === "dispatching" &&
    command.claimExpiresAt !== null &&
    command.claimExpiresAt > leaseNow
  );
}

export function updateSessionParticipant(
  row: SessionWithParticipants,
  input: SetParticipantInput,
  current: SessionWithParticipants["participants"][number] | undefined,
  { organizationId, userId }: { organizationId: string; userId: string },
) {
  if (input.role === null) {
    row.participants = row.participants.filter((person) => person.userId !== input.userId);
  } else if (current) {
    current.role = input.role;
    current.addedByUserId = userId;
  } else {
    row.participants.push({
      userId: input.userId,
      role: input.role,
      organizationId,
      sessionId: input.sessionId,
      addedByUserId: userId,
      createdAt: new Date(input.now),
    });
    row.participants.sort((a, b) => a.userId.localeCompare(b.userId));
  }
}

export function commandStateEvent(session: SessionRecord) {
  return stateEvent(
    session,
    session.state === "running" ? "stop_unconfirmed" : session.stateReason,
  );
}

export function replyRunEndedWithoutSuccess(run: TriggerRunRecord | undefined) {
  return run?.status === "failed" || run?.status === "timed_out" || run?.status === "canceled";
}

export const interactiveSessionLock = "isession-memory";

export function connectionPersistenceUnavailable(): never {
  throw new Error("connection persistence requires PostgreSQL");
}

export interface MemoryCliAuthorization extends CliAuthorizationRecord {
  deviceVerifier: string;
  userCodeVerifier: string;
  fingerprintVerifier: string;
  nextPollAt: Date;
  credential: { id: string; prefix: string; verifier: string } | null;
}

export type MemoryCliAuthorizationForPoll =
  | (MemoryCliAuthorization & { status: "approved"; approvedOrganizationId: string })
  | (MemoryCliAuthorization & { status: Exclude<MemoryCliAuthorization["status"], "approved"> });

export function attachmentSourceKey(
  providerEventReceiptId: string,
  provider: AttachmentProvider,
  sourceId: string,
): string {
  return `${providerEventReceiptId}:${provider}:${sourceId}`;
}
