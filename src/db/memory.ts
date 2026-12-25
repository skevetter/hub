import type { RerunStore } from "../reruns/store.js";
import type { AlertStore } from "../alerts/store.js";
import type { TimedOutReportStore } from "../daemons/report-store.js";
import type { AgentUsageStore } from "../usage/store.js";
import type { ConcurrencyStore } from "../workflows/concurrency-store.js";
import type { StoredKeyStore } from "../stored-keys/store.js";
import { wakeupDaemonUuid } from "./workflow-wakeups.js";
import { chartDayKey } from "../home/runs-per-day.js";
import {
  countMatchesByProject,
  triggerMatchActivity,
  type MatchEvidence,
} from "../home/trigger-matches.js";
import {
  DID_NOT_FINISH_STATUSES,
  FAILED_RUN_STATUSES,
  runStatusesFor,
} from "../triggers/run-status.js";
import { MemorySurfaceStore } from "../surfaces/memory-store.js";
import {
  OrganizationTriggerNotFoundError,
  ProjectSlugConflictError,
  TriggerNameConflictError,
} from "./errors.js";
import {
  linearRoutesForConnection,
  linearTriggerRoutesLock,
  organizationTriggerRoutesForSave,
} from "./linear-trigger-routes.js";
import { isCanceledExecution, type StopCleanupState } from "../triggers/run-stop.js";
import type { ScheduleStore } from "../triggers/schedule/index.js";
import type { GitHubNotificationStore } from "../triggers/github-notifications/index.js";
import type {
  ExecutionAuthorityRecord,
  ExecutionCredentialLease,
  ExecutionAuthorityStore,
} from "../execution-authority/index.js";
import type { RunReplyRecord, RunReplyScope } from "../run-replies/store.js";
import { capabilities } from "../interactive-sessions/access.js";
import {
  advanceForCommand,
  claimPatch,
  canRetryMessage,
  closeLinearPilotSession,
  exhaustedControlState,
  finalDeliveryCode,
  retryMessagePatch,
  sendRateCutoff,
  commandCapability,
  commandHash,
  commandLeaseEligible,
  commandRefusal,
  deliveryEvent,
  messageEvent,
  messageRecord,
  matchesLinearPilotRetirement,
  newCommand,
  newSession,
  observedSessionTransition,
  interruptCommand,
  profileRecord,
  profileSettings,
  profileValidation,
  profileVersionMatches,
  refused,
  replayCommand,
  sessionAudit,
  sessionPage,
  sessionUsage,
  settlePatch,
  startHash,
  canStartSessionAs,
  startParticipants,
  stateEvent,
  unsettledStatuses,
  validMessage,
  type ClaimCommandInput,
  type RetireLinearPilotSessionInput,
  type SaveSessionProfileInput,
  type SaveSessionProfileResult,
  type SetParticipantInput,
  type StartSessionResult,
  type AcceptCommandInput,
  type AcceptCommandResult,
  type SessionEventDraft,
  type StartSessionInput,
} from "../interactive-sessions/store.js";
import type {
  SessionAuditRecord,
  SessionCommandRecord,
  SessionEventRecord,
  StoredSessionProfile,
  SessionRecord,
  SessionWithParticipants,
} from "../interactive-sessions/types.js";
import {
  EXPIRED_CURSOR_DIAGNOSTIC,
  cursorDiagnosticDisposition,
  isExactSyncReceipt,
  readSyncAuditLink,
  syncPayloadDisposition,
  type GitHubSyncPayloadEvidence,
} from "../run-payload-retention/auxiliary-receipt-proof.js";
import {
  isLifecycleReceipt,
  proveReceipt,
  type ReceiptProofBranch,
} from "../run-payload-retention/receipt-proof.js";
import {
  STOP_INTERRUPT_LEASE_MS,
  STOP_INTERRUPT_MAX_AGE_MS,
  stopInterruptMayHaveSent,
  type StopInterruptCoverage,
  type StopInterruptState,
  type StopInterruptStore,
} from "./stop-interrupt.js";
import type { GitHubSyncAuditLink, AgentExecutionStatus, MachineStatus } from "./schema.js";
import { temporaryCredentialFact } from "../agent-sessions/credentials.js";
import { sessionLock, type AgentSessionAction } from "../agent-sessions/index.js";
import type { AgentSessionRecord } from "../agent-sessions/types.js";
import { coversExpectedFanout, expectedFanout } from "../run-payload-retention/fanout.js";
import {
  payloadCompletion,
  reduceRejection,
  summarizePayloadAgent,
  summarizeRunPayload,
  summarizeStepPayload,
  type RunPayloadSummary,
} from "../run-payload-retention/summary.js";
import {
  isProgressUnsettled,
  type AuxiliaryPayloadCandidate,
  type AuxiliaryPayloadKind,
  type RunPayloadDisposition,
} from "../run-payload-retention/store.js";
import { readScriptStepHandle } from "../workflows/script-output.js";
import { randomUUID } from "node:crypto";
import { parseCompiledHubConfig, type JsonValue } from "../config/compiler.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { linearConnectionRequiresReauthorization } from "../providers/linear/client.js";
import { ManualRunRejected } from "../triggers/manual/provider.js";
import {
  markedProviderReplay,
  preRoutingDropEvidence,
  requireManualReceiptReplayBinding,
} from "./receipt-replay.js";
import { launchedAgent, toProviderEventReceiptRecordSummary } from "./mappers.js";
import type {
  AgentExecutionRecord,
  AgentExecutionOutputAttempt,
  AgentExecutionHubAcknowledgementInput,
  AgentExecutionHubAcknowledgements,
  CancelTriggerRunInput,
  Database,
  InsertAgentExecutionInput,
  InsertMachineInput,
  MachineRecord,
  TerminateMachineFields,
  TransitionAgentExecutionFields,
  TransitionAgentExecutionResult,
  ProviderEventReceiptRecord,
  ProviderEventReplayMetadata,
  EnrollDaemonInput,
  EnrollmentTokenRecord,
  DaemonCloseInfo,
  DaemonRecord,
  CliAuthorizationRecord,
  CliAuthorizationDecisionInput,
  CliAuthorizationPollResult,
  StartCliAuthorizationInput,
  AdvanceGitHubConnectionAttemptInput,
  BindDiscordConnectionInput,
  BindGitHubConnectionInput,
  BindLinearConnectionInput,
  BindSlackConnectionInput,
  CompleteLinearProviderApplicationInput,
  CompleteSlackProviderApplicationInput,
  ConnectionStartAuthority,
  ConnectionProvider,
  ReadConnectionAttemptInput,
  StartConnectionAttemptInput,
  SwitchProjectConfigurationToManualInput,
  SetProjectGitHubConfigurationSourceInput,
  RecordConfigurationSyncAttemptInput,
  ConfigurationSyncAttemptRecord,
  AcceptDiscordEventInput,
  AcceptGitHubEventInput,
  AcceptLinearEventInput,
  AcceptSlackEventInput,
  DurableProviderEvent,
  GitHubInstallationSyncOwner,
  GitHubInstallationSyncClaim,
  GitHubLifecycleReceiptClaimInput,
  AttachmentProvider,
  AttachmentRecord,
  GitHubInstallationSyncResult,
  PersistManualEventInput,
  ManualEventPersistence,
  ManualReceiptReplayTarget,
  ProviderEventAcceptance,
  ProviderEventEvidence,
  CreateProjectInput,
  InsertProjectConfigurationRevisionInput,
  InsertAttachmentInput,
  ProjectConfigurationRevisionRecord,
  ProjectRecord,
  TenantRouteAccess,
  GitHubConnectionRecord,
  GitHubConfigurationTarget,
  DiscordConnectionRecord,
  SlackConnectionRecord,
  LinearConnectionRecord,
  GitHubRepositoryRecord,
  GitHubRepositorySnapshot,
  OrganizationConnectionUsage,
  OrganizationRunRecord,
  TriggerRunSummary,
  RunsDay,
  TriggerMatchWindow,
  DroppedEventPageRequest,
  DroppedEventPresence,
  ProjectTriggerRoute,
  MigrateProjectTriggersInput,
  OrganizationTriggerRecord,
  OrganizationTriggerRevisionRecord,
  PendingProjectTriggerMigration,
  SaveOrganizationTriggerInput,
  OrganizationTriggerRoute,
  CreateAcceptedTriggerRunInput,
  CreateRejectedTriggerRunInput,
  AcceptedTriggerRunRecord,
  RejectedTriggerRunRecord,
  TriggerRunRecord,
  TriggerRunAdmission,
  WorkflowStepExecutionInput,
  WorkflowStepRunRecord,
  WorkflowWakeupClaimOptions,
  WorkflowWakeupDaemonDeferral,
  WorkflowWakeupRecord,
  WorkflowAgentCompletionInput,
  WorkflowScriptStepStartInput,
  WorkflowScriptStepUpdate,
  WorkflowDeadlineKind,
  WorkflowDeadlineRecovery,
  ProjectActivityRunListRecord,
  OrganizationEntitlementsRecord,
  OperatorOrganizationRecord,
  StampOrganizationEntitlementsInput,
  OverrideOrganizationEntitlementsInput,
  ClearOrganizationEntitlementsOverrideInput,
  EntitlementChangeRecord,
  OrganizationUsageRecord,
  ConsumeOrganizationUsageInput,
  BillingPlanRecord,
  SyncBillingPlanInput,
  OrganizationBillingCustomerRecord,
  ReconcileOrganizationBillingInput,
  UpdateLinearConnectionTokensInput,
  LinearConnectionRefreshOperation,
  ActivityRunPageRecord,
  ActivityRunPageRequest,
  ActivityRunScope,
  TriggerListPage,
  TriggerListRequest,
  PendingHubActionScope,
} from "./types.js";
import {
  clearOverrideKey,
  entitlementOverridesSchema,
  mergeOverrides,
} from "../entitlements/catalog.js";
import {
  DROPPED_EVENT_CANDIDATE_LIMIT,
  droppedEventProvider,
  groupDropCounts,
  RECENT_DROP_COUNT_LIMIT,
} from "./dropped-events.js";
import {
  DEFAULT_UNSUPPORTED_LINEAR_RECEIPTS_PER_HOUR,
  UNSUPPORTED_LINEAR_RATE_LIMITED,
  UNSUPPORTED_LINEAR_RECEIPT_LIMIT,
  unsupportedLinearWindow,
  type UnsupportedLinearWindow,
} from "./unsupported-linear.js";
import { activityTimestampMicros, compareRunsNewestFirst } from "./activity-key.js";
import { hasTriggerEvent, triggerProviderEvent } from "./trigger-list.js";
import {
  displayedDropReason,
  GITHUB_LIFECYCLE_RECEIPT,
  ROUTING_DROP_REASONS,
  type ProviderEventDropReasonCode,
} from "../triggers/drop-reason.js";
import {
  isOrdinary,
  jsonbBytes,
  prepareTimelineData,
  timelineBudgetExceeded,
  timelineDedupeKey,
  timelineStepId,
} from "../run-timeline/data.js";
import { progressCooldownDecision, timelineAccountingBatchId } from "../run-timeline/store.js";
import type {
  AdmitProgressWriteInput,
  ProgressWriteAdmission,
  AppendRunTimelineEventInput,
  AppendRunTimelineEventResult,
  InsertRunProgressMessageInput,
  ProgressCredentialCooldown,
  RecordProgressCredentialCooldownInput,
  RecordRunTimelineDropsInput,
  RunProgressLeaseInput,
  RunProgressMessage,
  RunTimelineEvent,
  RunTimelineState,
  UpdateRunProgressMessageInput,
} from "../run-timeline/store.js";
import {
  attachmentSourceKey,
  commandLeaseActive,
  commandStateEvent,
  compareTriggerListKeys,
  connectionPersistenceUnavailable,
  entitlementSnapshot,
  interactiveSessionLock,
  replaySessionCommand,
  replyRunEndedWithoutSuccess,
  runtimeTriggerRoutes,
  updateSessionParticipant,
  usageKey,
  type MemoryCliAuthorization,
  type MemoryCliAuthorizationForPoll,
  type MemoryTriggerMigrationPlan,
} from "./memory/helpers/application.js";

const OUTPUT_ATTEMPT_LEASE_MS = 5 * 60_000;

type UnsupportedLinearReceiptKey = Pick<
  ProviderEventReceiptRecord,
  "id" | "receivedAt" | "deliveryId" | "signatureHash"
>;

export interface MemoryDatabaseOptions {
  schedules?: ScheduleStore;
  githubNotifications?: GitHubNotificationStore;
  onInsertAgentExecution?: (execution: AgentExecutionRecord) => void;
  organizationIds?: readonly string[];
  memberships?: readonly {
    userId: string;
    organizationId: string;
    organizationName: string;
    organizationSlug: string;
    membershipId: string;
    role: "owner" | "admin" | "member";
  }[];
  now?: () => Date;
  slackConnections?: readonly SlackConnectionRecord[];
  linearConnections?: readonly LinearConnectionRecord[];
  unsupportedLinearReceiptsPerHour?: number;
  githubConnections?: readonly GitHubConnectionRecord[];
  githubSyncOwner?: GitHubInstallationSyncOwner;
}

function transitionWithTerminalRun(
  transition: TransitionAgentExecutionResult,
  run: TriggerRunRecord | undefined,
): TransitionAgentExecutionResult {
  return !transition.transitioned || run === undefined || run.status === "running"
    ? transition
    : { ...transition, terminalRun: run };
}

function laterCooldown(previous: Date | null, next: Date | null): Date | null {
  if (next === null || (previous !== null && previous >= next)) return previous;
  return new Date(next);
}

function progressBlocksTimelineExpiry(progress: RunProgressMessage): boolean {
  return (
    isProgressUnsettled(progress) ||
    (progress.credentialRetryAt?.getTime() ?? 0) > Date.now() ||
    (progress.credentialRejectedUntil?.getTime() ?? 0) > Date.now()
  );
}

function progressCompensationIsDue(message: RunProgressMessage, now: Date): boolean {
  return (
    (message.state === "active" || message.state === "finished") &&
    (message.retryAt === null || message.retryAt <= now) &&
    message.compensationRequestedGen > message.compensationDoneGen &&
    (message.compensationNotBefore === null || message.compensationNotBefore <= now)
  );
}

function nextCompensationNotBefore(
  message: RunProgressMessage,
  pending: boolean,
  notBefore: Date | undefined,
): Date | null {
  return notBefore === undefined || (pending && message.compensationNotBefore === null)
    ? null
    : new Date(
        pending && message.compensationNotBefore !== null
          ? Math.min(message.compensationNotBefore.getTime(), notBefore.getTime())
          : notBefore,
      );
}

function readMemoryValue<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

function expiredLaunchRun(run: TriggerRunRecord | undefined, execution: AgentExecutionRecord) {
  return (
    run?.organizationId === execution.organizationId &&
    run.projectId === execution.projectId &&
    run.payloadExpiryState === "expired"
  );
}

function matchesPresenceOwner(
  owner: string | undefined,
  confirmed: string | undefined,
  uncertain: readonly string[],
): boolean {
  return owner === confirmed || (owner !== undefined && uncertain.includes(owner));
}

export function createMemoryDatabase(
  options: MemoryDatabaseOptions = {},
): Database &
  Pick<
    MemoryDatabase,
    | "listInteractiveSessionAuditEvents"
    | "setLinearConnection"
    | "removeLinearConnection"
    | "removeMemoryMember"
  > {
  return new MemoryDatabase(options);
}

class MemoryDatabase implements Database {
  private readonly replyDeliveries = new Map<string, RunReplyRecord>();
  readonly runReplies: Database["runReplies"] = {
    find: async (scope) => structuredClone(this.runReply(scope)),
    reserve: async (input) => {
      const reply = this.runReply(input);
      const run = this.triggerRuns.get(input.runId);
      if (reply === undefined || run?.status !== "succeeded" || run.payloadExpiryState != null)
        return "run_unavailable";
      if (reply.state !== "pending") return "already_handled";
      const now = this.options.now?.() ?? new Date();
      const cutoff = now.getTime() - 3_600_000;
      const attempts = [...this.replyDeliveries.values()].filter(
        (row) =>
          row.organizationId === input.organizationId &&
          row.attemptedAt !== null &&
          row.attemptedAt.getTime() > cutoff,
      );
      if (attempts.length >= input.perHour) {
        this.replyDeliveries.set(input.runId, {
          ...reply,
          state: "refused",
          failure: "rate_limited",
        });
        return "rate_limited";
      }
      this.replyDeliveries.set(input.runId, {
        ...reply,
        state: "sending",
        length: input.length,
        hash: input.hash,
        bindingHash: input.bindingHash,
        attemptedAt: now,
      });
      return "reserved";
    },
    finish: async (input) => {
      const reply = this.runReply(input);
      if (reply?.state !== input.from) return false;
      this.replyDeliveries.set(input.runId, {
        ...reply,
        state: input.failure === null ? "sent" : "refused",
        failure: input.failure,
      });
      return true;
    },
    recoverable: async (cutoff) => {
      const due = [...this.replyDeliveries.values()].flatMap((row) => {
        if (row.state !== "pending" && row.state !== "sending") return [];
        const run = this.triggerRuns.get(row.runId);
        const at = row.attemptedAt ?? run?.completedAt;
        const endedWithoutSuccess = row.state === "pending" && replyRunEndedWithoutSuccess(run);
        return at != null && (at <= cutoff || endedWithoutSuccess) ? [{ at, row }] : [];
      });
      return structuredClone(
        due
          .sort((a, b) => a.at.getTime() - b.at.getTime() || a.row.runId.localeCompare(b.row.runId))
          .slice(0, 50)
          .map(({ row }) => row),
      );
    },
  };

  private runReply({ organizationId, runId }: RunReplyScope) {
    const row = this.replyDeliveries.get(runId);
    return row?.organizationId === organizationId ? row : undefined;
  }

  private readonly surfaces = new MemorySurfaceStore({
    connection: (workspaceId) => this.linearConnections.get(workspaceId),
    isMember: (organizationId, userId) =>
      this.sessionMemberRole(organizationId, userId) !== undefined,
    profile: (id) => this.sessionProfiles.get(id.toLowerCase()),
    session: (organizationId, id) => this.scopedInteractiveSession(organizationId, id)?.session,
  });
  createSurfaceIdentity: Database["createSurfaceIdentity"] = (...args) =>
    this.surfaces.createSurfaceIdentity(...args);
  findSurfaceIdentity: Database["findSurfaceIdentity"] = (...args) =>
    this.surfaces.findSurfaceIdentity(...args);
  listSurfaceIdentities: Database["listSurfaceIdentities"] = (...args) =>
    this.surfaces.listSurfaceIdentities(...args);
  removeSurfaceIdentity: Database["removeSurfaceIdentity"] = (...args) =>
    this.withAdvisoryLock(interactiveSessionLock, () =>
      this.surfaces.removeSurfaceIdentity(...args),
    );
  findSurfacePolicy: Database["findSurfacePolicy"] = (...args) =>
    this.surfaces.findSurfacePolicy(...args);
  saveSurfacePolicy: Database["saveSurfacePolicy"] = (...args) =>
    this.surfaces.saveSurfacePolicy(...args);
  findSurfaceBinding: Database["findSurfaceBinding"] = (...args) =>
    this.surfaces.findSurfaceBinding(...args);
  findSurfaceBindingGeneration: Database["findSurfaceBindingGeneration"] = (...args) =>
    this.surfaces.findSurfaceBindingGeneration(...args);
  supersedeSurfaceBinding: Database["supersedeSurfaceBinding"] = (...args) =>
    this.surfaces.supersedeSurfaceBinding(...args);
  private readonly sessionProfiles = new Map<string, StoredSessionProfile>();
  private readonly interactiveSessions = new Map<string, SessionWithParticipants>();
  private readonly interactiveSessionsByOrganization = new Map<string, SessionWithParticipants[]>();
  private readonly interactiveCommands = new Map<
    string,
    [SessionCommandRecord, ...SessionCommandRecord[]]
  >();
  private readonly interactiveEvents = new Map<string, SessionEventRecord[]>();
  private readonly interactiveAudit = new Map<string, SessionAuditRecord[]>();

  listInteractiveSessionAuditEvents(
    organizationId: string,
    sessionId: string,
  ): SessionAuditRecord[] {
    const row = this.scopedInteractiveSession(organizationId, sessionId);
    return row ? structuredClone(this.interactiveAudit.get(row.session.id) ?? []) : [];
  }

  private saveSessionAudit(record: SessionAuditRecord) {
    const audit = this.interactiveAudit.get(record.subjectId) ?? [];
    audit.push(structuredClone(record));
    this.interactiveAudit.set(record.subjectId, audit);
  }

  listSessionProfiles: Database["listSessionProfiles"] = async (organizationId) =>
    structuredClone(
      [...this.sessionProfiles.values()]
        .filter((profile) => profile.organizationId === organizationId)
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    );

  findSessionProfile: Database["findSessionProfile"] = async (organizationId, id) => {
    const profile = this.sessionProfiles.get(id.toLowerCase());
    return profile?.organizationId === organizationId ? structuredClone(profile) : undefined;
  };

  saveSessionProfile: Database["saveSessionProfile"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const { organizationId, userId } = input.principal;
      const settings = profileSettings(input);
      const invalid = profileValidation(input);
      if (invalid) return invalid;
      const role = this.sessionMemberRole(organizationId, userId);
      if (!role || role === "member") return "forbidden";
      const daemon = await this.findDaemonForOrganization(organizationId, input.daemonId);
      if (daemon?.status !== "active" || !daemon.permissions.includes("hub.execute"))
        return "daemon_unavailable";
      if (role !== "owner" && this.sessionDaemonEnroller(organizationId, daemon) !== userId) {
        return "forbidden";
      }
      return this.storeSessionProfile(input, settings, { organizationId, userId, role });
    });

  private storeSessionProfile(
    input: SaveSessionProfileInput,
    settings: ReturnType<typeof profileSettings>,
    { organizationId, userId, role }: StartSessionInput["principal"],
  ): SaveSessionProfileResult {
    const current =
      input.id === null ? undefined : this.sessionProfiles.get(input.id.toLowerCase());
    if (!profileVersionMatches(input, current)) return "version_conflict";
    if (current && role !== "owner" && current.createdByUserId !== userId) return "forbidden";
    if (
      [...this.sessionProfiles.values()].some(
        (profile) =>
          profile.organizationId === organizationId &&
          profile.name === input.name &&
          profile.id !== current?.id,
      )
    )
      return "name_taken";
    const record = profileRecord(input, settings, current);
    this.sessionProfiles.set(record.id, structuredClone(record));
    return structuredClone(record);
  }

  startInteractiveSession: Database["startInteractiveSession"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const { organizationId, userId } = input.principal;
      const currentRole = this.sessionMemberRole(organizationId, userId);
      const requester = input.nativeRequester;
      if (!canStartSessionAs(input, currentRole)) return refused("forbidden");
      if (
        requester &&
        !this.surfaces.isCurrentRequester(
          { organizationId, workspaceId: requester.workspaceId, userId },
          requester.identityId,
        )
      )
        return refused("forbidden");
      const people = startParticipants(input);
      const hash = startHash(input, people);
      const prior = [...this.interactiveSessions.values()].find(
        ({ session }) =>
          session.organizationId === organizationId &&
          session.startedByUserId === userId &&
          session.startIdempotencyKey === input.idempotencyKey.toLowerCase(),
      );
      if (prior) return this.replaySessionStart(prior, userId, hash, input);
      const profile = this.profileForSessionStart(input, { organizationId, userId, requester });
      if (typeof profile === "string") return refused(profile);
      const capacity = await this.startCapacity(profile, input);
      if (capacity) return refused(capacity);
      if (!people.every((person) => this.sessionMemberRole(organizationId, person.userId)))
        return refused("invalid_participant");
      if (!(await this.consumeOrganizationUsage(sessionUsage(input.principal, input.usage))))
        return refused("usage_limit");
      return this.createSessionStart(input, profile, { organizationId, userId, people, hash });
    });

  private replaySessionStart(
    prior: SessionWithParticipants,
    userId: string,
    hash: string,
    input: StartSessionInput,
  ): StartSessionResult {
    if (!this.sessionRights(prior, userId)?.view) return refused("forbidden");
    return prior.session.startRequestHash === hash
      ? {
          status: "replayed",
          ...structuredClone({
            session: prior.session,
            command: replayCommand(
              readMemoryValue(
                readMemoryValue(
                  this.interactiveCommands.get(prior.session.id),
                  "interactive session commands unavailable",
                )[0],
                "interactive session start command unavailable",
              ),
              input.bodyCutoff,
            ),
          }),
        }
      : refused("idempotency_conflict");
  }

  private profileForSessionStart(
    input: StartSessionInput,
    {
      organizationId,
      userId,
      requester,
    }: { organizationId: string; userId: string; requester: StartSessionInput["nativeRequester"] },
  ) {
    if (!validMessage(input.message)) return "message_too_long";
    const profile = this.sessionProfiles.get(input.profileId.toLowerCase());
    if (profile?.organizationId !== organizationId || profile.status !== "active")
      return "profile_unavailable";
    if (profile.version !== input.profileVersion) return "profile_changed";
    if (requester && profile.createdByUserId !== userId) return "forbidden";
    return profile;
  }

  private createSessionStart(
    input: StartSessionInput,
    profile: StoredSessionProfile,
    {
      organizationId,
      userId,
      people,
      hash,
    }: {
      organizationId: string;
      userId: string;
      people: ReturnType<typeof startParticipants>;
      hash: string;
    },
  ): StartSessionResult {
    const session = newSession(input, profile, hash);
    const command = newCommand(session, input, {
      kind: "message",
      delivery: "steer",
      body: input.message,
      requestHash: hash,
    });
    const row: SessionWithParticipants = {
      session,
      participants: people.map(({ userId: participantId, role }) => ({
        userId: participantId,
        role,
        organizationId,
        sessionId: session.id,
        addedByUserId: userId,
        createdAt: input.now,
      })),
    };
    this.interactiveSessions.set(session.id, row);
    const organizationSessions = this.interactiveSessionsByOrganization.get(organizationId);
    if (organizationSessions === undefined) {
      this.interactiveSessionsByOrganization.set(organizationId, [row]);
    } else {
      organizationSessions.push(row);
    }
    this.interactiveCommands.set(session.id, [structuredClone(command)]);
    this.interactiveEvents.set(session.id, []);
    this.appendSessionEvents(row, session, input.now, [stateEvent(session), messageEvent(command)]);
    this.saveSessionAudit(
      sessionAudit(session, {
        actorIdentity: userId,
        action: "started",
        evidence: { profileId: profile.id, commandId: command.id },
        now: input.now,
      }),
    );
    return { status: "created", ...structuredClone({ session: row.session, command }) };
  }

  acceptInteractiveSessionCommand: Database["acceptInteractiveSessionCommand"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const { organizationId, userId } = input.principal;
      const row = this.scopedInteractiveSession(organizationId, input.sessionId);
      if (!row) return refused("not_found");
      const { session } = row;
      const accessRefusal = this.sessionCommandAccessRefusal(row, userId, input);
      if (accessRefusal) return refused(accessRefusal);
      if (input.kind === "retry") return this.rearmSessionMessage(row, input);
      const commands = readMemoryValue(
        this.interactiveCommands.get(session.id),
        "interactive session commands unavailable",
      );
      const hash = commandHash(input);
      const prior = commands.find(
        (command) =>
          command.authorUserId === userId &&
          command.idempotencyKey === input.idempotencyKey.toLowerCase(),
      );
      if (prior) return replaySessionCommand(session, prior, hash, input);
      const refusal = this.sessionCommandRefusal(session, input);
      if (refusal) return refused(refusal);
      if (input.kind === "message") {
        const limits = this.sessionMessageLimit(session, commands, userId, input);
        if (limits) return refused(limits);
        if (!(await this.consumeOrganizationUsage(sessionUsage(input.principal, input.usage))))
          return refused("usage_limit");
      }
      return this.recordSessionCommand(row, input, { session, commands, userId, hash });
    });

  private sessionCommandAccessRefusal(
    row: SessionWithParticipants,
    userId: string,
    input: AcceptCommandInput,
  ) {
    const rights = this.sessionRights(row, userId);
    const allowed = rights?.[commandCapability[input.kind]];
    if (!rights?.view && !allowed) return "not_found";
    if (!allowed) return "forbidden";
    return undefined;
  }

  private sessionCommandRefusal(session: SessionRecord, input: AcceptCommandInput) {
    if (input.kind !== "close" && !this.activeSessionDaemon(session)) return "daemon_unavailable";
    return commandRefusal(session, input);
  }

  private sessionMessageLimit(
    session: SessionRecord,
    commands: SessionCommandRecord[],
    userId: string,
    input: Extract<AcceptCommandInput, { kind: "message" }>,
  ) {
    const cutoff = sendRateCutoff(input.now);
    const recent = commands.filter(
      (entry) =>
        entry.kind === "message" && entry.authorUserId === userId && entry.createdAt > cutoff,
    );
    if (recent.length >= input.maxMessagesPerMinute) return "rate_limited";
    if (this.queuedMessageCount(session) >= input.maxQueued) return "queue_full";
    return undefined;
  }

  private recordSessionCommand(
    row: SessionWithParticipants,
    input: Exclude<AcceptCommandInput, { kind: "retry" }>,
    {
      session,
      commands,
      userId,
      hash,
    }: { session: SessionRecord; commands: SessionCommandRecord[]; userId: string; hash: string },
  ): AcceptCommandResult {
    const next = advanceForCommand(session, input);
    const command = newCommand(next, input, {
      kind: input.kind,
      delivery: input.kind === "message" ? input.delivery : null,
      body: input.kind === "message" ? input.message : null,
      requestHash: hash,
    });
    const drafts =
      input.kind === "message"
        ? [messageEvent(command)]
        : [stateEvent(next), ...this.supersedeInteractiveCommands(session, input.kind, input.now)];
    commands.push(structuredClone(command));
    this.appendSessionEvents(row, next, input.now, drafts);
    this.saveSessionAudit(
      sessionAudit(session, {
        actorIdentity: userId,
        action: input.kind,
        evidence: { commandId: command.id },
        now: input.now,
      }),
    );
    return { status: "accepted", ...structuredClone({ session: row.session, command }) };
  }

  listInteractiveSessions: Database["listInteractiveSessions"] = async (
    organizationId,
    viewer,
    page,
  ) => {
    const role = this.sessionMemberRole(organizationId, viewer.userId);
    if (viewer.organizationId !== organizationId || !role) return sessionPage([], page.limit);
    const rows = [...this.interactiveSessions.values()]
      .filter(
        ({ session, participants }) =>
          session.organizationId === organizationId &&
          (page.filter !== "active" || session.state !== "closed") &&
          capabilities({ ...viewer, role }, session, participants).view,
      )
      .map(({ session }) => session)
      .filter(
        (session) =>
          !page.cursor ||
          session.lastActivityAt < page.cursor.lastActivityAt ||
          (session.lastActivityAt.getTime() === page.cursor.lastActivityAt.getTime() &&
            session.id < page.cursor.id),
      )
      .sort(
        (a, b) =>
          b.lastActivityAt.getTime() - a.lastActivityAt.getTime() || b.id.localeCompare(a.id),
      );
    return structuredClone(sessionPage(rows, page.limit));
  };

  hasOwnInteractiveSession: Database["hasOwnInteractiveSession"] = async ({
    organizationId,
    userId,
  }) => {
    if (!this.sessionMemberRole(organizationId, userId)) return false;
    for (const { session, participants } of this.interactiveSessionsByOrganization.get(
      organizationId,
    ) ?? []) {
      if (
        session.startedByUserId === userId ||
        participants.some((person) => person.userId === userId)
      )
        return true;
    }
    return false;
  };

  findInteractiveSession: Database["findInteractiveSession"] = async (organizationId, sessionId) =>
    structuredClone(this.scopedInteractiveSession(organizationId, sessionId));

  listInteractiveSessionMessages: Database["listInteractiveSessionMessages"] = async (
    organizationId,
    sessionId,
    page,
    cutoff,
  ) => {
    if (!this.scopedInteractiveSession(organizationId, sessionId)) return [];
    return structuredClone(
      readMemoryValue(
        this.interactiveCommands.get(sessionId.toLowerCase()),
        "interactive session commands unavailable",
      )
        .filter(
          (command) =>
            command.kind === "message" &&
            (page.beforeOrdinal === null || command.ordinal < page.beforeOrdinal),
        )
        .toReversed()
        .slice(0, page.limit)
        .map((command) => messageRecord(command, cutoff)),
    );
  };

  listInteractiveSessionEvents: Database["listInteractiveSessionEvents"] = async (
    organizationId,
    sessionId,
    afterSeq,
    limit,
  ) => {
    if (!this.scopedInteractiveSession(organizationId, sessionId)) return [];
    return structuredClone(
      readMemoryValue(
        this.interactiveEvents.get(sessionId.toLowerCase()),
        "interactive session events unavailable",
      )
        .filter((event) => event.seq > afterSeq)
        .slice(0, limit),
    );
  };

  claimInteractiveSessionCommand: Database["claimInteractiveSessionCommand"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const row = this.scopedInteractiveSession(input.organizationId, input.sessionId);
      if (!row || row.session.state === "failed") return undefined;
      const { session } = row;
      if (!this.activeSessionDaemon(session)) return undefined;
      const leaseNow = this.now();
      const drafts: SessionEventDraft[] = [];
      const candidates = readMemoryValue(
        this.interactiveCommands.get(session.id),
        "interactive session commands unavailable",
      ).filter(
        (command) =>
          command.generation === session.generation &&
          (input.lane !== "message" || command.kind === "message") &&
          (input.lane !== "control" || command.kind !== "message") &&
          (session.state !== "closed" || command.kind === "close"),
      );
      if (candidates.some((command) => commandLeaseActive(command, leaseNow))) return undefined;
      const { nextSession, claimed } = this.claimSessionCandidate(row, input, {
        session,
        leaseNow,
        drafts,
        candidates,
      });
      if (drafts.length > 0) this.appendSessionEvents(row, nextSession, input.now, drafts);
      return structuredClone(claimed);
    });

  private claimSessionCandidate(
    row: SessionWithParticipants,
    input: ClaimCommandInput,
    {
      session,
      leaseNow,
      drafts,
      candidates,
    }: {
      session: SessionRecord;
      leaseNow: Date;
      drafts: SessionEventDraft[];
      candidates: SessionCommandRecord[];
    },
  ) {
    for (const command of candidates) {
      if (!commandLeaseEligible(command, input, session.state, leaseNow)) continue;
      const rights = this.sessionRights(row, command.authorUserId);
      const patch = claimPatch(command, input, rights, leaseNow);
      Object.assign(command, structuredClone(patch));
      drafts.push(deliveryEvent(command));
      if (command.status === "dispatching") return { nextSession: session, claimed: command };
      const nextSession = exhaustedControlState(session, command, input.now);
      if (nextSession === session) continue;
      drafts.push(commandStateEvent(nextSession));
      if (nextSession.state === "closed")
        drafts.push(...this.supersedeInteractiveCommands(nextSession, "close", input.now));
      return { nextSession, claimed: undefined };
    }
    return { nextSession: session, claimed: undefined };
  }

  settleInteractiveSessionCommand: Database["settleInteractiveSessionCommand"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const row = this.scopedInteractiveSession(input.organizationId, input.sessionId);
      if (!row || row.session.generation !== input.generation) return false;
      const leaseNow = this.now();
      const command = readMemoryValue(
        this.interactiveCommands.get(row.session.id),
        "interactive session commands unavailable",
      ).find(
        (entry) =>
          entry.id === input.commandId.toLowerCase() &&
          entry.generation === input.generation &&
          entry.status === "dispatching" &&
          entry.claimOwner === input.claimOwner &&
          entry.attempts === input.attempts &&
          entry.claimExpiresAt !== null &&
          entry.claimExpiresAt > leaseNow,
      );
      if (!command) return false;
      Object.assign(
        command,
        settlePatch(input.status, input.now, finalDeliveryCode(command, input)),
      );
      const next =
        input.status === "unknown" || input.status === "failed"
          ? exhaustedControlState(row.session, command, input.now)
          : row.session;
      const drafts = [deliveryEvent(command)];
      if (next !== row.session) {
        drafts.push(
          stateEvent(next, next.state === "running" ? "stop_unconfirmed" : next.stateReason),
        );
        if (next.state === "closed")
          drafts.push(...this.supersedeInteractiveCommands(next, "close", input.now));
      }
      this.appendSessionEvents(row, next, input.now, drafts);
      return true;
    });

  bindInteractiveSessionAgent: Database["bindInteractiveSessionAgent"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const row = this.scopedInteractiveSession(input.organizationId, input.sessionId);
      if (!row || row.session.generation !== input.generation || row.session.state !== "starting")
        return false;
      const { session } = row;
      if (session.daemonAgentId !== null) {
        return (
          session.daemonAgentId === input.agentId && session.daemonWorkspaceId === input.workspaceId
        );
      }
      const next = {
        ...session,
        daemonAgentId: input.agentId,
        daemonWorkspaceId: input.workspaceId,
      };
      this.appendSessionEvents(row, next, input.now, [stateEvent(next)]);
      return true;
    });

  applyInteractiveSessionState: Database["applyInteractiveSessionState"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const row = this.scopedInteractiveSession(input.organizationId, input.sessionId);
      if (!row) return undefined;
      const { session } = row;
      const next =
        input.to === "closed"
          ? this.retireLinearPilotSession(session, input)
          : observedSessionTransition(session, input);
      if (!next) return undefined;
      if (
        next.state !== session.state ||
        next.stateReason !== session.stateReason ||
        next.turn !== session.turn
      ) {
        const drafts = [stateEvent(next)];
        if (input.to !== "closed" && input.reason === "daemon_revoked")
          drafts.push(...this.supersedeInteractiveCommands(session, "close", input.now));
        this.appendSessionEvents(row, next, input.now, drafts);
      }
      return structuredClone(row.session);
    });

  private retireLinearPilotSession(session: SessionRecord, input: RetireLinearPilotSessionInput) {
    const { organizationId, ownerUserId, workspaceId, profileId } = input;
    if (
      !matchesLinearPilotRetirement(session, input) ||
      this.sessionMemberRole(organizationId, ownerUserId) !== "owner" ||
      !this.surfaces.isCurrentRequester(
        { organizationId, workspaceId, userId: ownerUserId },
        session.requesterIdentityId,
      )
    )
      return undefined;
    return closeLinearPilotSession(
      session,
      input,
      this.sessionProfiles.get(profileId),
      this.interactiveCommands.get(session.id)?.[0],
    );
  }

  setInteractiveSessionParticipant: Database["setInteractiveSessionParticipant"] = (input) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const { organizationId, userId } = input.principal;
      const row = this.scopedInteractiveSession(organizationId, input.sessionId);
      if (!row) return "not_found";
      const refusal = this.sessionParticipantRefusal(row, input, { organizationId, userId });
      if (refusal) return refusal;
      const current = row.participants.find((person) => person.userId === input.userId);
      if ((current?.role ?? null) === input.role) return input.role === null ? "removed" : "set";
      if (this.removesLastSessionController(row, input, current, organizationId))
        return "last_controller";
      updateSessionParticipant(row, input, current, { organizationId, userId });
      const data = { userId: input.userId, role: input.role };
      this.appendSessionEvents(row, row.session, input.now, [
        { kind: "participants", commandId: null, data },
      ]);
      this.saveSessionAudit(
        sessionAudit(row.session, {
          actorIdentity: userId,
          action: "participant_changed",
          evidence: data,
          now: input.now,
        }),
      );
      return input.role === null ? "removed" : "set";
    });

  private sessionParticipantRefusal(
    row: SessionWithParticipants,
    input: SetParticipantInput,
    { organizationId, userId }: { organizationId: string; userId: string },
  ) {
    const rights = this.sessionRights(row, userId);
    if (!rights?.view) return "not_found";
    if (!rights.manageParticipants) return "forbidden";
    if (input.role !== null && !this.sessionMemberRole(organizationId, input.userId))
      return "not_member";
    return undefined;
  }

  private removesLastSessionController(
    row: SessionWithParticipants,
    input: SetParticipantInput,
    current: SessionWithParticipants["participants"][number] | undefined,
    organizationId: string,
  ) {
    return (
      current?.role === "controller" &&
      input.role !== "controller" &&
      !row.participants.some(
        (person) =>
          person.userId !== input.userId &&
          person.role === "controller" &&
          this.sessionMemberRole(organizationId, person.userId),
      )
    );
  }

  listRecoverableInteractiveSessions: Database["listRecoverableInteractiveSessions"] = async (
    organizationId,
    daemonId,
  ) =>
    structuredClone(
      [...this.interactiveSessions.values()]
        .map(({ session }) => session)
        .filter(
          (session) =>
            session.organizationId === organizationId &&
            session.state !== "closed" &&
            (daemonId === null || session.daemonId === daemonId),
        )
        .sort((a, b) => a.id.localeCompare(b.id)),
    );

  expireInteractiveSessionMessageBodies: Database["expireInteractiveSessionMessageBodies"] = (
    cutoff,
    limit,
    now,
  ) =>
    this.withAdvisoryLock(interactiveSessionLock, async () => {
      const batch = [...this.interactiveCommands.values()]
        .flat()
        .filter((command) => command.body !== null && command.createdAt < cutoff)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        .slice(0, limit);
      for (const command of batch) {
        command.body = null;
        command.bodyExpiredAt = new Date(now);
        if (command.updatedAt < now) command.updatedAt = new Date(now);
      }
      return batch.length;
    });

  private async startCapacity(
    profile: StoredSessionProfile,
    input: StartSessionInput,
  ): Promise<"daemon_unavailable" | "active_limit" | undefined> {
    const { organizationId } = input.principal;
    const daemon = await this.findDaemonForOrganization(organizationId, profile.daemonId);
    if (
      daemon?.status !== "active" ||
      daemon.presence !== "connected" ||
      !daemon.permissions.includes("hub.execute")
    ) {
      return "daemon_unavailable";
    }
    const active = [...this.interactiveSessions.values()].filter(
      ({ session }) =>
        session.organizationId === organizationId &&
        session.daemonId === profile.daemonId &&
        session.state !== "closed",
    );
    if (active.length >= input.maxActivePerDaemon) return "active_limit";
    if (
      input.nativeRequester &&
      [...this.interactiveSessions.values()].filter(
        ({ session }) =>
          session.organizationId === organizationId &&
          session.profileId === profile.id &&
          session.state !== "closed",
      ).length >= profile.maxActive
    )
      return "active_limit";
    return undefined;
  }

  private scopedInteractiveSession(organizationId: string, id: string) {
    const row = this.interactiveSessions.get(id.toLowerCase());
    return row?.session.organizationId === organizationId ? row : undefined;
  }

  private sessionDaemonEnroller(organizationId: string, daemon: DaemonRecord) {
    if (daemon.registeredByCliCredentialId === null) return undefined;
    const enrollment = Array.from(this.cliAuthorizations.values()).find(
      (authorization) =>
        authorization.credential?.id === daemon.registeredByCliCredentialId &&
        authorization.approvedOrganizationId === organizationId,
    );
    return enrollment?.approvedByUserId;
  }

  private sessionMemberRole(organizationId: string, userId: string) {
    return this.memberships.find(
      (member) => member.organizationId === organizationId && member.userId === userId,
    )?.role;
  }

  private sessionRights(row: SessionWithParticipants, userId: string | null) {
    if (userId === null) return undefined;
    const { organizationId } = row.session;
    const role = this.sessionMemberRole(organizationId, userId);
    return role
      ? capabilities({ userId, organizationId, role }, row.session, row.participants)
      : undefined;
  }

  private rearmSessionMessage(
    row: SessionWithParticipants,
    input: Extract<AcceptCommandInput, { kind: "retry" }>,
  ): AcceptCommandResult {
    const { session } = row;
    const userId = input.principal.userId;
    const retryKey = input.idempotencyKey.toLowerCase();
    const requestHash = commandHash(input);
    const prior = this.priorSessionRetry(session.id, userId, retryKey);
    if (prior && prior.evidence["requestHash"] !== requestHash)
      return refused("idempotency_conflict");
    if (!prior) {
      if (!this.activeSessionDaemon(session)) return refused("daemon_unavailable");
      const refusal = commandRefusal(session, input);
      if (refusal) return refused(refusal);
    }
    const command = readMemoryValue(
      this.interactiveCommands.get(session.id),
      "interactive session commands unavailable",
    ).find(
      (entry) =>
        entry.id === input.commandId.toLowerCase() &&
        entry.authorUserId === userId &&
        entry.generation === input.generation,
    );
    if (!command) return refused("not_retryable");
    if (prior)
      return {
        status: "replayed",
        ...structuredClone({ session, command: replayCommand(command, input.bodyCutoff) }),
      };
    if (!canRetryMessage(command, input.bodyCutoff)) return refused("not_retryable");
    if (this.queuedMessageCount(session) >= input.maxQueued) return refused("queue_full");
    Object.assign(command, retryMessagePatch(command, input.now));
    this.appendSessionEvents(row, session, input.now, [deliveryEvent(command)]);
    this.saveSessionAudit(
      sessionAudit(session, {
        actorIdentity: userId,
        action: "retry",
        evidence: { commandId: command.id, retryKey, requestHash },
        now: input.now,
      }),
    );
    return { status: "accepted", ...structuredClone({ session: row.session, command }) };
  }

  private priorSessionRetry(sessionId: string, userId: string, retryKey: string) {
    return this.interactiveAudit
      .get(sessionId)
      ?.find(
        (event) =>
          event.action === "interactive_session.retry" &&
          event.actorIdentity === userId &&
          event.evidence["retryKey"] === retryKey,
      );
  }

  private queuedMessageCount(session: SessionRecord): number {
    const commands = this.interactiveCommands.get(session.id) ?? [];
    const queued = commands.filter(
      (command) =>
        command.generation === session.generation &&
        command.kind === "message" &&
        command.failureCode !== "delivery_unconfirmed" &&
        unsettledStatuses.some((status) => status === command.status),
    );
    return queued.length;
  }

  private activeSessionDaemon(session: SessionRecord): boolean {
    const daemon = this.daemons.get(session.daemonId);
    return daemon?.status === "active" && daemon.permissions.includes("hub.execute");
  }

  private supersedeInteractiveCommands(
    session: SessionRecord,
    kind: "stop" | "close" | "replace",
    now: Date,
  ) {
    const drafts: SessionEventDraft[] = [];
    for (const command of readMemoryValue(
      this.interactiveCommands.get(session.id),
      "interactive session commands unavailable",
    )) {
      if (command.generation !== session.generation) continue;
      const patch = interruptCommand(command, kind, now);
      if (!patch) continue;
      Object.assign(command, structuredClone(patch));
      drafts.push(deliveryEvent(command));
    }
    return drafts;
  }

  private appendSessionEvents(
    row: SessionWithParticipants,
    session: SessionRecord,
    now: Date,
    drafts: readonly SessionEventDraft[],
  ) {
    const events = readMemoryValue(
      this.interactiveEvents.get(session.id),
      "interactive session events unavailable",
    );
    events.push(
      ...drafts.map((event, index) => ({
        ...event,
        organizationId: session.organizationId,
        sessionId: session.id,
        seq: session.hubSeq + index + 1,
        at: new Date(now),
      })),
    );
    row.session = structuredClone({
      ...session,
      hubSeq: session.hubSeq + drafts.length,
      lastActivityAt: session.lastActivityAt > now ? session.lastActivityAt : now,
      updatedAt: session.updatedAt > now ? session.updatedAt : now,
    });
  }

  async scanUnknownTemporaryCredentials(after: string | null, limit: number): Promise<string[]> {
    return [...this.agentExecutions.values()]
      .filter(
        (row) =>
          (after === null || row.id > after) &&
          row.usedTemporaryCredentials == null &&
          row.launchIntent !== null &&
          row.launchIntentExpiredAt == null,
      )
      .map(({ id }) => id)
      .sort((left, right) => left.localeCompare(right))
      .slice(0, limit);
  }

  async backfillTemporaryCredentialFact(id: string): Promise<boolean> {
    const row = this.agentExecutions.get(id);
    if (
      row?.launchIntent == null ||
      row.usedTemporaryCredentials != null ||
      row.launchIntentExpiredAt != null
    )
      return false;
    const fact = temporaryCredentialFact(row.launchIntent);
    if (fact === null) return false;
    this.agentExecutions.set(id, { ...row, usedTemporaryCredentials: fact });
    return true;
  }

  async scanAuxiliaryPayloads(
    kind: AuxiliaryPayloadKind,
    after: string | null,
    cutoff: Date,
    limit: number,
  ): Promise<AuxiliaryPayloadCandidate[]> {
    const inPage = (id: string) => after === null || id > after;
    const page = <T extends { id: string }>(items: T[]) =>
      items.sort((left, right) => left.id.localeCompare(right.id)).slice(0, limit);
    if (kind === "launchIntent") {
      return page(
        [...this.agentExecutions.values()].filter(
          (row) => row.launchIntent !== null && inPage(row.id),
        ),
      ).map((row) => this.launchIntentCandidate(row, cutoff));
    }
    if (kind === "session") {
      return page(
        [...this.agentSessions.values()].filter(
          (row) => row.optionsReducedAt == null && inPage(row.id),
        ),
      ).map((row) => this.sessionOptionsCandidate(row, cutoff));
    }
    return page(
      [...this.machines.values()].filter(
        (machine) =>
          inPage(machine.id) &&
          machine.status === "terminated" &&
          machine.terminatedAt !== null &&
          machine.terminatedAt < cutoff &&
          (machine.triggerContext != null ||
            machine.specs != null ||
            machine.shutdownReason !== null) &&
          ![...this.agentExecutions.values()].some(
            (execution) => execution.machineId === machine.id,
          ) &&
          ![...this.daemons.values()].some((daemon) => daemon.machineId === machine.id),
      ),
    ).map((machine) => ({
      id: machine.id,
      disposition: "machine_legacy",
      ageFrom: machine.terminatedAt,
    }));
  }

  async expireLaunchIntent(id: string, cutoff: Date, now: Date): Promise<boolean> {
    const execution = this.agentExecutions.get(id);
    if (execution?.launchIntent == null) return false;
    const candidate = this.launchIntentCandidate(execution, cutoff);
    if (candidate.disposition !== "eligible") return false;
    this.agentExecutions.set(id, {
      ...execution,
      launchIntent: null,
      launchIntentExpiredAt: new Date(now),
      launchRunId: candidate.runId,
      launchAgent: summarizePayloadAgent(execution.launchIntent.agent),
    });
    return true;
  }

  async reduceSessionOptions(id: string, cutoff: Date, now: Date): Promise<boolean> {
    const prior = this.agentSessions.get(id);
    if (prior === undefined || prior.optionsReducedAt != null) return false;
    const key = sessionLock(prior);
    if (this.advisoryLocks.has(key)) return false;
    return this.withAdvisoryLock(key, async () => {
      const session = this.agentSessions.get(id);
      if (
        session === undefined ||
        session.optionsReducedAt != null ||
        session.continuationKey !== prior.continuationKey ||
        !session.agentId ||
        !session.workspaceId ||
        this.sessionOptionsCandidate(session, cutoff).disposition !== "eligible"
      )
        return false;
      this.agentSessions.set(id, {
        ...session,
        agentId: session.agentId,
        workspaceId: session.workspaceId,
        optionsReducedAt: new Date(now),
        creationOptions: {
          ...summarizePayloadAgent(session.creationOptions),
          toolPolicy: session.creationOptions.toolPolicy,
        },
      });
      return true;
    });
  }

  private launchIntentCandidate(
    execution: AgentExecutionRecord,
    cutoff: Date,
  ): AuxiliaryPayloadCandidate & { runId: string | null } {
    const ids = this.launchIntentRunIds(execution);
    const [runId = null] = ids;
    const run = runId === null ? undefined : this.triggerRuns.get(runId);
    const ageFrom = execution.completedAt ?? execution.startedAt;
    let disposition: AuxiliaryPayloadCandidate["disposition"] = "eligible";
    if (execution.hubActionAcknowledgements.finishExecutionCall?.status === "running")
      disposition = "pending_hub_action";
    else if (execution.usedTemporaryCredentials == null) disposition = "flag_unknown";
    else if (this.launchIntentHasLiveOwner(execution, ids, runId, run)) disposition = "live_owner";
    else if (ageFrom >= cutoff) disposition = "not_old_enough";
    return { id: execution.id, ageFrom, disposition, runId };
  }

  private launchIntentRunIds(execution: AgentExecutionRecord) {
    const declared = execution.launchIntent?.triggerRunId ?? null;
    const ids = new Set(
      [...this.workflowStepRuns.values()]
        .filter(
          (step) =>
            step.id === execution.workflowStepRunId || step.agentExecutionId === execution.id,
        )
        .map((step) => step.triggerRunId),
    );
    if (declared !== null) ids.add(declared);
    return ids;
  }

  private launchIntentHasLiveOwner(
    execution: AgentExecutionRecord,
    ids: Set<string>,
    runId: string | null,
    run: TriggerRunRecord | undefined,
  ) {
    return (
      this.hasUnsettledExecution(execution) ||
      ids.size > 1 ||
      (execution.workflowStepRunId !== null && runId === null) ||
      (runId !== null && !expiredLaunchRun(run, execution))
    );
  }

  private sessionOptionsCandidate(
    session: AgentSessionRecord,
    cutoff: Date,
  ): AuxiliaryPayloadCandidate {
    const executions = [...this.agentExecutions.values()].filter(
      (row) => row.agentSessionId === session.id,
    );
    const ageFrom =
      executions.reduce<Date | null>((latest, execution) => {
        const activity = execution.completedAt ?? execution.startedAt;
        return latest === null || activity > latest ? activity : latest;
      }, null) ??
      this.agentSessionCreatedAt.get(session.id) ??
      null;
    const disposition =
      !session.agentId || !session.workspaceId
        ? "unbound_session"
        : this.boundSessionOptionsDisposition(executions, ageFrom, cutoff);
    return { id: session.id, ageFrom, disposition };
  }

  private boundSessionOptionsDisposition(
    executions: AgentExecutionRecord[],
    ageFrom: Date | null,
    cutoff: Date,
  ): AuxiliaryPayloadCandidate["disposition"] {
    if (executions.length === 0) return "unused_session";
    if (!executions.some((execution) => execution.agentSessionAction !== null))
      return "incomplete_bootstrap";
    if (
      executions.some(
        (execution) =>
          execution.hubActionAcknowledgements.finishExecutionCall?.status === "running",
      )
    )
      return "pending_hub_action";
    if (executions.some((execution) => this.hasUnsettledExecution(execution))) return "live_owner";
    if (executions.some((execution) => execution.usedTemporaryCredentials == null))
      return "flag_unknown";
    if (ageFrom !== null && ageFrom >= cutoff) return "not_old_enough";
    return "eligible";
  }

  private hasUnsettledExecution(execution: AgentExecutionRecord): boolean {
    return (
      execution.completedAt === null ||
      execution.status === "spawning" ||
      execution.status === "running" ||
      (execution.hubAction !== null && execution.hubActionCompletedAt === null) ||
      Object.values(execution.outputDeliveryAttempts).some(
        (attempt) => attempt.status === "pending",
      ) ||
      this.authorityRecords.has(execution.id) ||
      [...this.authorityLeases.values()].some((lease) => lease.executionId === execution.id)
    );
  }

  scanReceiptPayloads: Database["scanReceiptPayloads"] = async (
    after,
    cutoff,
    limit,
    state = "intact",
  ) => {
    const page = [...this.providerEventReceipts.values()]
      .filter(
        (receipt) =>
          (after === null || receipt.id > after) &&
          (state === "intact"
            ? receipt.payloadExpiryState == null
            : receipt.payloadExpiryState === state),
      )
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, limit);
    const candidates = page
      .filter(
        (receipt) =>
          !isLifecycleReceipt(receipt) ||
          ![...this.githubInstallationSyncs.values()].some(
            (sync) =>
              sync.deliveryId === receipt.deliveryId ||
              sync.signatureHash === receipt.signatureHash,
          ),
      )
      .map((receipt) => ({
        id: receipt.id,
        ageFrom: receipt.receivedAt,
        disposition: this.receiptProof(receipt, cutoff).disposition,
      }));
    return {
      candidates,
      nextCursor: page.length === limit ? (page.at(-1)?.id ?? null) : null,
    };
  };

  expireReceiptPayload: Database["expireReceiptPayload"] = async (id, cutoff, now) => {
    const receipt = this.providerEventReceipts.get(id);
    if (receipt === undefined || receipt.payloadExpiryState === "expired")
      return { status: "skipped", disposition: "changed_or_missing" };
    const proof = this.receiptProof(receipt, cutoff);
    if (proof.disposition !== "eligible" && proof.disposition !== "expiring")
      return { status: "skipped", disposition: proof.disposition };
    this.providerEventReceipts.set(id, {
      ...receipt,
      payload: {},
      acceptedRoutes: null,
      preRoutingDrop: null,
      manualReplayBinding:
        proof.disposition === "eligible" ? proof.binding : (receipt.manualReplayBinding ?? null),
      payloadExpiryState: "expired",
      payloadExpiredAt: receipt.payloadExpiredAt ?? new Date(now),
    });
    return { status: "expired" };
  };

  private receiptProof(receipt: ProviderEventReceiptRecord, cutoff: Date) {
    const branches = this.receiptProofBranches(receipt.id);
    const connections =
      receipt.provider === "github"
        ? this.githubConnections.values()
        : this.linearConnections.values();
    const legacyBindingValid =
      (receipt.provider === "github" || receipt.provider === "linear") &&
      [...connections].some(
        (connection) =>
          connection.id === receipt.connectionId &&
          connection.organizationId === receipt.organizationId &&
          (receipt.providerApplicationId === null ||
            connection.providerApplicationId === receipt.providerApplicationId),
      );
    return proveReceipt(
      {
        ...receipt,
        legacyBindingValid,
        hasCapability: [...this.attachments.values()].some(
          (cap) => cap.providerEventReceiptId === receipt.id,
        ),
        hasLifecycleWork:
          receipt.provider === "github" &&
          [...this.githubInstallationSyncs.values()].some(
            (sync) =>
              sync.retryAt !== null &&
              (sync.deliveryId === receipt.deliveryId ||
                sync.signatureHash === receipt.signatureHash),
          ),
      },
      branches,
      (id) => this.configurationRevisions.get(id),
      cutoff,
    );
  }

  private receiptProofBranches(receiptId: string) {
    const branches: ReceiptProofBranch[] = [];
    for (const project of this.triggerRunIdsByProviderEventReceipt.get(receiptId)?.values() ?? []) {
      for (const id of project.values()) {
        const run = this.triggerRuns.get(id);
        if (run === undefined) continue;
        branches.push(this.receiptProofBranch(run));
      }
    }
    return branches;
  }

  private receiptProofBranch(run: TriggerRunRecord): ReceiptProofBranch {
    const work = this.runPayloadWorkDisposition(run);
    const blocker = work === "live" || work === "cleanup_blocked" ? "live_execution" : work;
    return {
      ...run,
      payloadExpiryState: run.payloadExpiryState ?? null,
      payloadExpiredAt: run.payloadExpiredAt ?? null,
      blocker: blocker === "eligible" ? null : blocker,
    };
  }

  scanGitHubSyncPayloads: Database["scanGitHubSyncPayloads"] = async (after, cutoff, limit) =>
    [...this.githubInstallationSyncs.values()]
      .filter((sync) => sync.payloadExpiredAt === null && (after === null || sync.id > after))
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, limit)
      .map((sync) => ({
        id: sync.id,
        ageFrom: sync.settledAt ?? sync.receivedAt,
        disposition: this.syncDisposition(sync, cutoff),
        receiptCopyAgeFrom:
          [...this.providerEventReceipts.values()].find(
            (receipt) =>
              receipt.signatureHash === sync.signatureHash &&
              receipt.payloadExpiryState == null &&
              isLifecycleReceipt(receipt),
          )?.receivedAt ?? null,
      }));

  expireGitHubSyncPayload: Database["expireGitHubSyncPayload"] = async (id, cutoff, now) => {
    const sync = this.githubInstallationSyncs.get(id);
    if (sync === undefined || sync.payloadExpiredAt !== null)
      return { status: "skipped", disposition: "changed_or_missing" };
    const disposition = this.syncDisposition(sync, cutoff);
    if (disposition !== "eligible") return { status: "skipped", disposition };
    const link = readSyncAuditLink(sync.auditLink);
    const copy =
      link?.kind === "receipt" ? this.providerEventReceipts.get(link.receiptId) : undefined;
    if (copy !== undefined) {
      this.providerEventReceipts.set(copy.id, {
        ...copy,
        payload: {},
        acceptedRoutes: null,
        preRoutingDrop: null,
        manualReplayBinding: null,
        payloadExpiryState: "expired",
        payloadExpiredAt: new Date(now),
      });
    }
    this.githubInstallationSyncs.set(id, { ...sync, payload: {}, payloadExpiredAt: new Date(now) });
    return { status: "expired", receiptCopy: copy !== undefined };
  };

  private hasAnySyncCopy(
    sync: Pick<GitHubLifecycleReceiptClaimInput, "deliveryId" | "signatureHash">,
    checkDelivery: boolean,
  ) {
    return [...this.providerEventReceipts.values()].some(
      (receipt) =>
        receipt.signatureHash === sync.signatureHash ||
        (checkDelivery && receipt.deliveryId === sync.deliveryId),
    );
  }

  private syncDisposition(sync: MemoryGitHubSync, cutoff: Date) {
    const link = readSyncAuditLink(sync.auditLink);
    const copy =
      link?.kind === "receipt" ? this.providerEventReceipts.get(link.receiptId) : undefined;
    return syncPayloadDisposition(
      sync,
      copy === undefined
        ? undefined
        : {
            ...copy,
            hasReferences:
              this.triggerRunIdsByProviderEventReceipt.has(copy.id) ||
              [...this.attachments.values()].some((cap) => cap.providerEventReceiptId === copy.id),
          },
      this.hasAnySyncCopy(sync, link?.kind === "none"),
      cutoff,
    );
  }

  scanGitHubCursorDiagnostics: Database["scanGitHubCursorDiagnostics"] = async (
    after,
    cutoff,
    limit,
  ) => {
    const status = this.notificationStatus;
    return limit === 0 || (after !== null && after >= "notifications") || status.lastError === null
      ? []
      : [
          {
            source: "notifications",
            ageFrom: status.lastErrorAt,
            disposition: cursorDiagnosticDisposition(status, cutoff),
          },
        ];
  };

  expireGitHubCursorDiagnostic: Database["expireGitHubCursorDiagnostic"] = async (
    source,
    cutoff,
    now,
  ) => {
    const status = this.notificationStatus;
    if (source !== "notifications" || status.lastError === null)
      return { status: "skipped", disposition: "changed_or_missing" };
    const disposition = cursorDiagnosticDisposition(status, cutoff);
    if (disposition !== "eligible") return { status: "skipped", disposition };
    status.lastError = EXPIRED_CURSOR_DIAGNOSTIC;
    status.diagnosticExpiredAt = new Date(now);
    return { status: "expired" };
  };

  async scanRunPayloads(after: string | null, cutoff: Date, limit: number, countOnly: boolean) {
    return [...this.triggerRuns.values()]
      .filter(
        (run) =>
          (after === null || run.id > after) &&
          run.payloadExpiryState !== "expired" &&
          (countOnly ||
            (run.status !== "running" &&
              run.completedAt !== null &&
              (run.completedAt < cutoff || run.payloadExpiryState === "expiring"))),
      )
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, limit)
      .map((run) => ({
        id: run.id,
        disposition: this.runPayloadDisposition(run, cutoff),
        ageFrom: run.completedAt ?? run.createdAt,
      }));
  }

  async expireRunPayloadChunk(id: string, cutoff: Date, now: Date) {
    const run = this.triggerRuns.get(id);
    if (
      run === undefined ||
      run.payloadExpiryState === "expired" ||
      this.runPayloadDisposition(run, cutoff) !== "eligible"
    )
      return "skipped";
    const steps = this.listSteps(id);
    if (run.payloadExpiryState == null) {
      this.stageRunPayload(run, steps, now);
      return "expiring";
    }
    const executions = this.runPayloadExecutions(run, steps)
      .filter(
        (execution) =>
          execution.result != null ||
          execution.triggerContext != null ||
          execution.outputContext != null ||
          (execution.completedByAgentAt !== null && execution.payloadCompletion == null),
      )
      .slice(0, 50);
    if (executions.length > 0) {
      for (const execution of executions) {
        this.agentExecutions.set(execution.id, {
          ...execution,
          payloadCompletion: payloadCompletion(execution),
          result: null,
          triggerContext: null,
          outputContext: null,
        });
      }
      return "expiring";
    }
    const chunk = steps.filter((step) => step.payloadSummary == null).slice(0, 50);
    if (chunk.length > 0) {
      for (const step of chunk) {
        this.workflowStepRuns.set(step.id, {
          ...step,
          payloadSummary: summarizeStepPayload(step),
          output: null,
          failureReason: null,
          dispatchIntent: null,
        });
      }
      return "expiring";
    }
    this.triggerRuns.set(id, { ...run, payloadExpiryState: "expired" });
    return "expired";
  }

  private stageRunPayload(
    run: TriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    now: Date,
  ) {
    const stepCounts: RunPayloadSummary["stepCounts"] = {};
    for (const step of steps) stepCounts[step.status] = (stepCounts[step.status] ?? 0) + 1;
    const receipt = this.providerEventReceipts.get(run.providerEventReceiptId);
    if (receipt === undefined) throw new Error("run payload receipt unavailable");
    const summary = summarizeRunPayload({
      run,
      receipt,
      stepCounts,
      timeline: this.runTimelineStates.get(run.id),
      progress: this.runProgressMessages.get(run.id),
    });
    const reduced = {
      ...run,
      payloadExpiredAt: new Date(now),
      payloadExpiryState: "expiring" as const,
      payloadSummary: summary,
      prompt: "",
      inputs: {},
      values: {},
      triggerContext: {},
      outputContext: {},
      conversation: null,
    };
    this.triggerRuns.set(
      run.id,
      reduced.outcome === "rejected"
        ? { ...reduced, rejection: reduceRejection(reduced.rejection) }
        : { ...reduced, failureReason: summary.failureCode },
    );
  }

  private runPayloadDisposition(run: TriggerRunRecord, cutoff: Date): RunPayloadDisposition {
    if (run.status === "running") return "live";
    if (run.completedAt === null) return "missing_completion";
    if (run.completedAt >= cutoff && run.payloadExpiryState !== "expiring") return "not_old_enough";
    const work = this.runPayloadWorkDisposition(run);
    if (work !== "eligible") return work;
    return this.hasUnresolvedRunFanout(run.providerEventReceiptId)
      ? "fan_out_unresolved"
      : "eligible";
  }

  private runPayloadWorkDisposition(run: TriggerRunRecord) {
    if (run.status === "running") return "live";
    const steps = this.listSteps(run.id);
    if (
      steps.some(
        (step) =>
          scriptCleanupPending(step) ||
          (step.agentExecutionId === null && readScriptStepHandle(step.output) !== undefined),
      )
    )
      return "cleanup_blocked";
    if (
      this.workflowWakeups.has(run.id) ||
      steps.some(
        (step) =>
          step.status === "running" || (step.status === "pending" && step.dispatchIntent !== null),
      ) ||
      this.runPayloadExecutions(run, steps).some(isRunExecutionUnfinished)
    )
      return "live";
    if (hasPendingRunNotification(run)) return "notification_pending";
    const message = this.runProgressMessages.get(run.id);
    if (message !== undefined && isProgressUnsettled(message)) return "reporter_pending";
    return "eligible";
  }

  private hasUnresolvedRunFanout(receiptId: string): boolean {
    const receipt = this.providerEventReceipts.get(receiptId);
    if (receipt === undefined || receipt.payloadExpiryState != null) return true;
    const expected = expectedFanout(receipt, (id) => this.configurationRevisions.get(id));
    const branches = this.triggerRunIdsByProviderEventReceipt.get(receiptId);
    const runs = [...(branches?.values() ?? [])].flatMap((project) =>
      [...project.values()].flatMap((id) => {
        const run = this.triggerRuns.get(id);
        return run === undefined ? [] : [run];
      }),
    );
    return !coversExpectedFanout(expected, runs);
  }

  private runPayloadExecutions(run: TriggerRunRecord, steps: readonly WorkflowStepRunRecord[]) {
    return [...this.agentExecutions.values()].filter((execution) => {
      if (execution.organizationId !== run.organizationId || execution.projectId !== run.projectId)
        return false;
      return (
        steps.some(
          (step) =>
            execution.workflowStepRunId === step.id || execution.id === step.agentExecutionId,
        ) ||
        (execution.workflowStepRunId === null &&
          (execution.launchRunId === run.id ||
            (execution.launchIntent?.kind === "launch_machine" &&
              execution.launchIntent.triggerRunId === run.id)))
      );
    });
  }

  // This test double has no background work. Scheduling tests use the actual embedded/PG runtime.
  get schedules(): ScheduleStore {
    return (
      this.options.schedules ?? {
        async tick() {
          return 0;
        },
      }
    );
  }
  get concurrency(): ConcurrencyStore {
    const unsupported = () => Promise.reject(new Error("concurrency needs an SQL database"));
    return {
      admit: unsupported,
      markSuperseded: unsupported,
      oldestWaiting: unsupported,
      countAhead: unsupported,
    };
  }

  get storedKeys(): StoredKeyStore {
    const unsupported = () => Promise.reject(new Error("stored keys need an SQL database"));
    // The trigger editor lists key names, and this double never holds any.
    const list = () => Promise.resolve([]);
    return { list, find: unsupported, save: unsupported, remove: unsupported };
  }
  // Running again needs real SQL; a run page asks only for the list.
  get reruns(): RerunStore {
    return {
      persistReceipt: () => Promise.reject(new Error("re-runs need an SQL database")),
      list: () => Promise.resolve([]),
    };
  }
  // Alerts need real SQL. The notifier's tick is all that reaches this double.
  get timedOutReports(): TimedOutReportStore {
    return { record: () => Promise.reject(new Error("reports need an SQL database")) };
  }
  get agentUsage(): AgentUsageStore {
    const unsupported = () => Promise.reject(new Error("agent usage needs an SQL database"));
    return { record: unsupported, byTrigger: unsupported };
  }

  get alerts(): AlertStore {
    const unsupported = () => Promise.reject(new Error("alerts need an SQL database"));
    return {
      readDestination: unsupported,
      saveDestination: unsupported,
      readTriggerSetting: unsupported,
      saveTriggerSetting: unsupported,
      lastFailure: unsupported,
      async enqueue() {},
      async claim() {
        return undefined;
      },
      markDelivered: unsupported,
      markRetry: unsupported,
      markAbandoned: unsupported,
      async prune() {},
    };
  }
  // Like schedules, polling needs real SQL; tests of it use the embedded runtime. This double
  // keeps only the status the Triggers page reads, and no cursor, so it never polls GitHub.
  get githubNotifications(): GitHubNotificationStore {
    this.notificationStore ??= this.options.githubNotifications ?? this.memoryNotificationStore();
    return this.notificationStore;
  }
  private readonly notificationStatus = {
    lastSuccessAt: null,
    lastError: null,
    lastErrorAt: null,
    nextPollAt: null,
    diagnosticExpiredAt: null,
  } as {
    lastSuccessAt: Date | null;
    lastError: string | null;
    lastErrorAt: Date | null;
    nextPollAt: Date | null;
    diagnosticExpiredAt: Date | null;
  };

  private notificationStore: GitHubNotificationStore | undefined;
  private memoryNotificationStore(): GitHubNotificationStore {
    const status = this.notificationStatus;
    return {
      exclusive: (operation) => operation(),
      async readCursor() {
        return undefined;
      },
      async saveCursor(cursor) {
        status.nextPollAt = cursor.nextPollAt;
      },
      async deliver() {
        return { started: 0, deferred: false };
      },
      async recordSuccess(now) {
        status.lastSuccessAt = now;
        status.lastError = null;
        status.diagnosticExpiredAt = null;
      },
      async recordFailure(now, message) {
        status.lastError = message;
        status.lastErrorAt = now;
        status.diagnosticExpiredAt = null;
      },
      async readStatus() {
        const { lastSuccessAt, lastError, lastErrorAt, nextPollAt } = status;
        return { lastSuccessAt, lastError, lastErrorAt, nextPollAt };
      },
      countDelivered: async (organizationId, since) =>
        [...this.providerEventReceipts.values()].filter(
          (receipt) =>
            receipt.organizationId === organizationId &&
            receipt.provider === "github_notification" &&
            receipt.receivedAt.getTime() >= since.getTime(),
        ).length,
    };
  }
  private readonly providerEventReceipts = new Map<string, ProviderEventReceiptRecord>();
  private readonly providerEventReceiptIdsByDelivery = new Map<string, string>();
  private readonly providerEventReceiptIdsBySignature = new Map<string, string>();
  private readonly machines = new Map<string, MachineRecord>();
  private readonly agentExecutions = new Map<string, AgentExecutionRecord>();
  private readonly stopInterruptStates = new Map<string, StopInterruptState>();
  private readonly stopInterruptClaims = new Map<string, { token: string; until: number }>();
  private readonly stopInterruptCheckedAt = new Map<string, number>();
  private readonly stopInterruptWrites = new Map<string, { agentId: string; startedAt: number }>();

  readonly stopInterrupts: StopInterruptStore = {
    claim: async (id, token, generation) => {
      const execution = this.agentExecutions.get(id);
      const now = this.now().getTime();
      if (
        execution?.hubAction !== "interrupt" ||
        execution.hubActionCompletedAt !== null ||
        !isCanceledExecution(execution) ||
        (execution.hubActionAcknowledgements.stopInterruptGeneration ?? null) !== generation ||
        this.hasLiveStopInterruptClaim(id, now)
      )
        return undefined;
      this.stopInterruptClaims.set(id, { token, until: now + STOP_INTERRUPT_LEASE_MS });
      this.stopInterruptCheckedAt.set(id, now);
      this.setStopInterruptGeneration(execution, token);
      return {
        state: structuredClone(this.stopInterruptStates.get(id) ?? null),
        expired: this.stopInterruptExpired(execution, now),
      };
    },
    coverage: async (id, agentId) => {
      const current = this.agentExecutions.get(id);
      const requestedAt = this.stopInterruptStates.get(id)?.requestedAt;
      if (current === undefined || requestedAt === undefined) return undefined;
      const acceptedAt = Date.parse(requestedAt);
      let uncertain = false;
      for (const prior of this.agentExecutions.values()) {
        if (prior.id === id || prior.daemonId !== current.daemonId) continue;
        const coverage = this.priorStopInterruptCoverage(prior, agentId, acceptedAt);
        if (coverage === "coalesced") return coverage;
        if (coverage === "delivery_unconfirmed") uncertain = true;
      }
      return uncertain ? "delivery_unconfirmed" : undefined;
    },
    start: async (id, token, agentId) => {
      const claim = this.stopInterruptClaims.get(id);
      const execution = this.agentExecutions.get(id);
      const state = this.stopInterruptStates.get(id);
      const now = this.now().getTime();
      if (
        execution?.hubActionCompletedAt !== null ||
        claim?.token !== token ||
        claim.until <= now ||
        state === undefined ||
        stopInterruptMayHaveSent(state) ||
        this.stopInterruptExpired(execution, now)
      )
        return false;
      state.startedAt = new Date(now).toISOString();
      if (agentId !== undefined) state.startedAgentId = agentId;
      claim.until = now + STOP_INTERRUPT_LEASE_MS;
      return true;
    },
    recordWrite: async (id, token) => {
      if (this.stopInterruptClaims.get(id)?.token === token) this.rememberStopWrite(id);
    },
    resetUnsent: async (id, token) => {
      const state = this.stopInterruptStates.get(id);
      if (this.stopInterruptClaims.get(id)?.token === token && state !== undefined) {
        delete state.startedAt;
        delete state.startedAgentId;
      }
    },
    acknowledge: async (id, token, peers) => {
      const state = this.stopInterruptStates.get(id);
      if (this.stopInterruptClaims.get(id)?.token !== token || state === undefined) return false;
      state.acknowledgedPeerIds = peers;
      this.rememberStopWrite(id);
      return true;
    },
    complete: async (id, token, outcome) => {
      if (this.stopInterruptClaims.get(id)?.token !== token) return;
      this.stopInterruptStates.set(id, {
        ...(this.stopInterruptStates.get(id) ?? { approvedPeerIds: [] }),
        outcome,
      });
      await this.completeHubAction(id, "interrupt");
      this.stopInterruptClaims.delete(id);
    },
    release: async (id, token) => {
      if (this.stopInterruptClaims.get(id)?.token !== token) return;
      this.stopInterruptClaims.delete(id);
      const execution = this.agentExecutions.get(id);
      if (execution?.hubActionCompletedAt === null)
        this.setStopInterruptGeneration(execution, `${token}:released`);
    },
    revoke: async (daemonId) => {
      for (const execution of this.agentExecutions.values()) {
        if (
          execution.daemonId !== daemonId ||
          execution.hubAction !== "interrupt" ||
          execution.hubActionCompletedAt !== null ||
          !isCanceledExecution(execution)
        )
          continue;
        const state = this.stopInterruptStates.get(execution.id);
        if (state?.acknowledgedPeerIds !== undefined) continue;
        this.stopInterruptStates.set(execution.id, {
          ...(state ?? { approvedPeerIds: [] }),
          outcome: stopInterruptMayHaveSent(state) ? "delivery_unconfirmed" : "target_gone",
        });
        this.stopInterruptClaims.delete(execution.id);
        await this.completeHubAction(execution.id, "interrupt");
      }
    },
  };

  private hasLiveStopInterruptClaim(id: string, now: number): boolean {
    return (this.stopInterruptClaims.get(id)?.until ?? 0) > now;
  }

  private hasRecentStopWrite(id: string, agentId: string, acceptedAt: number): boolean {
    const write = this.stopInterruptWrites.get(id);
    return write?.agentId === agentId && write.startedAt >= acceptedAt;
  }

  private priorStopInterruptCoverage(
    prior: AgentExecutionRecord,
    agentId: string,
    acceptedAt: number,
  ): StopInterruptCoverage | undefined {
    if (this.hasRecentStopWrite(prior.id, agentId, acceptedAt)) return "coalesced";
    const attempt = this.stopInterruptStates.get(prior.id);
    if (
      (attempt?.startedAgentId ?? prior.daemonAgentId) === agentId &&
      attempt?.startedAt !== undefined &&
      Date.parse(attempt.startedAt) >= acceptedAt
    ) {
      return attempt.acknowledgedPeerIds !== undefined ? "coalesced" : "delivery_unconfirmed";
    }
    return undefined;
  }

  private rememberStopWrite(id: string): void {
    const state = this.stopInterruptStates.get(id);
    const agentId = state?.startedAgentId ?? this.agentExecutions.get(id)?.daemonAgentId;
    if (agentId == null || state?.startedAt === undefined) return;
    this.stopInterruptWrites.set(id, { agentId, startedAt: Date.parse(state.startedAt) });
  }

  private stopInterruptExpired(execution: AgentExecutionRecord, now: number) {
    const requestedAt = this.stopInterruptStates.get(execution.id)?.requestedAt;
    const ageStart =
      requestedAt === undefined ? execution.completedAt?.getTime() : Date.parse(requestedAt);
    return ageStart !== undefined && now - ageStart >= STOP_INTERRUPT_MAX_AGE_MS;
  }

  private setStopInterruptGeneration(
    execution: AgentExecutionRecord,
    stopInterruptGeneration: string,
  ) {
    this.agentExecutions.set(execution.id, {
      ...execution,
      hubActionAcknowledgements: {
        ...execution.hubActionAcknowledgements,
        stopInterruptGeneration,
      },
    });
  }

  private readonly triggerRuns = new Map<string, TriggerRunRecord>();
  private readonly organizationRunOrder = new Map<string, { id: string; createdAt: number }[]>();
  private readonly runTimelineStates = new Map<string, RunTimelineState>();
  private readonly runTimelineEvents = new Map<string, RunTimelineEvent[]>();
  private readonly runTimelineDedupe = new Map<string, Map<string, number>>();
  private readonly runTimelineAccountingBatchIds = new Map<string, string[]>();
  private readonly runProgressMessages = new Map<string, RunProgressMessage>();
  private readonly triggerRunIdsByProviderEventReceipt = new Map<
    string,
    Map<string, Map<string, string>>
  >();
  private readonly workflowStepRuns = new Map<string, WorkflowStepRunRecord>();
  private readonly workflowWakeups = new Map<string, WorkflowWakeupRecord>();
  private readonly attachments = new Map<string, AttachmentRecord>();
  private readonly attachmentIdsBySource = new Map<string, string>();
  private readonly enrollmentTokens = new Map<string, EnrollmentTokenRecord>();
  private readonly cliAuthorizations = new Map<string, MemoryCliAuthorization>();
  private readonly daemons = new Map<string, DaemonRecord>();
  private readonly daemonConnectionIds = new Map<string, string>();
  private readonly organizationEntitlements = new Map<string, OrganizationEntitlementsRecord>();
  private readonly entitlementChanges: EntitlementChangeRecord[] = [];
  private readonly organizationUsage = new Map<string, OrganizationUsageRecord>();
  private readonly billingPlans = new Map<string, BillingPlanRecord>();
  private readonly organizationBillingCustomers = new Map<
    string,
    OrganizationBillingCustomerRecord
  >();
  private readonly advisoryLocks = new Map<string, Promise<void>>();
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly configurationRevisions = new Map<string, ProjectConfigurationRevisionRecord>();
  private readonly configurationAuthorities = new Map<string, "manual" | "github">();
  private readonly githubConfigurationSources = new Map<
    string,
    {
      githubConnectionId: string;
      githubRepositoryId: number;
      githubRepositoryFullName: string;
      githubDefaultBranch: string;
      automaticDeploymentEnabled: boolean;
    }
  >();
  private readonly configurationSyncAttempts = new Map<string, ConfigurationSyncAttemptRecord[]>();
  private readonly projectTriggerRoutes = new Map<string, ProjectTriggerRoute[]>();
  private readonly organizationTriggers = new Map<string, OrganizationTriggerRecord>();
  private readonly organizationTriggerRevisions = new Map<
    string,
    OrganizationTriggerRevisionRecord
  >();
  private readonly migratedProjects = new Set<string>();
  private readonly organizationTriggerRoutes = new Map<string, OrganizationTriggerRoute[]>();
  private readonly githubRepositories = new Map<string, GitHubRepositoryRecord>();
  private readonly githubConnections = new Map<number, GitHubConnectionRecord>();
  private readonly discordConnections = new Map<string, DiscordConnectionRecord>();
  private readonly slackConnections = new Map<string, SlackConnectionRecord>();
  private readonly unsupportedLinearBudgets = new Map<
    string,
    {
      window: UnsupportedLinearWindow;
      receipts: Map<string, UnsupportedLinearReceiptKey>;
    }
  >();
  private readonly linearConnections = new Map<string, LinearConnectionRecord>();
  private readonly organizationIds: Set<string>;
  private readonly memberships: NonNullable<MemoryDatabaseOptions["memberships"]>[number][];
  private readonly homeChecklistCompletions = new Map<string, Date>();

  constructor(private readonly options: MemoryDatabaseOptions = {}) {
    this.memberships = [...(options.memberships ?? [])];
    this.organizationIds = new Set([
      ...(options.organizationIds ?? []),
      ...this.memberships.map(({ organizationId }) => organizationId),
    ]);
    for (const connection of options.githubConnections ?? [])
      this.githubConnections.set(connection.installationId, connection);
    for (const connection of options.slackConnections ?? []) {
      this.slackConnections.set(connection.teamId, connection);
    }
    for (const connection of options.linearConnections ?? []) {
      this.linearConnections.set(connection.linearOrganizationId, connection);
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async appendRunTimelineEvent(
    input: AppendRunTimelineEventInput,
  ): Promise<AppendRunTimelineEventResult> {
    const maxEvents = input.maxEvents ?? 500;
    if (!Number.isInteger(maxEvents) || maxEvents < 50 || maxEvents > 5000) {
      throw new RangeError("Invalid timeline event limit");
    }
    const stepId = timelineStepId(input.stepId ?? "");
    const dedupeKey = timelineDedupeKey(input.kind, stepId, input.data);
    const opened = this.openTimelineForAppend(input, dedupeKey);
    if (opened === undefined || !("eventCount" in opened)) return opened;
    const state = opened;
    const notice = this.hasTimelineTruncationNotice(state.triggerRunId);
    const data = this.prepareTimelineAppendData(state, input);
    const bytes = jsonbBytes(data);
    if (timelineBudgetExceeded({ state, kind: input.kind, bytes, maxEvents, notice })) {
      this.dropTimelineEvent(state, input, notice);
      return { reason: "cap" };
    }
    const event: RunTimelineEvent = {
      triggerRunId: state.triggerRunId,
      organizationId: state.organizationId,
      seq: state.eventCount + 1,
      kind: input.kind,
      at: new Date(input.at),
      stepId,
      data,
    };
    this.insertTimelineEvent(state, event);
    this.finishTimelineAppend(state, input, event, { dedupeKey, bytes });
    return { seq: event.seq, inserted: true };
  }

  private prepareTimelineAppendData(state: RunTimelineState, input: AppendRunTimelineEventInput) {
    if (state.stepEndCount >= 100 || input.kind === "run_finished")
      this.refreshTimelineStepOmissions(state);
    return prepareTimelineData(
      input.kind,
      input.kind === "run_finished"
        ? { ...input.data, stepRowsOmitted: state.stepRowsOmitted }
        : input.data,
    );
  }

  private finishTimelineAppend(
    state: RunTimelineState,
    input: AppendRunTimelineEventInput,
    event: RunTimelineEvent,
    accounting: { dedupeKey: string | undefined; bytes: number },
  ): void {
    const { dedupeKey, bytes } = accounting;
    if (dedupeKey !== undefined) {
      const dedupe = this.runTimelineDedupe.get(state.triggerRunId) ?? new Map<string, number>();
      dedupe.set(dedupeKey, event.seq);
      this.runTimelineDedupe.set(state.triggerRunId, dedupe);
    }
    if (isOrdinary(input.kind)) state.byteCount += bytes;
    if (input.kind === "step_finished") {
      state.stepEndCount += 1;
      state.stepEndBytes += bytes;
      if (state.stepEndCount >= 100) this.refreshTimelineStepOmissions(state);
    }
    if (input.kind === "run_finished") {
      state.sealedSeq = event.seq;
      state.sealedAt = new Date(input.at);
    }
  }

  async recordRunTimelineDrops(input: RecordRunTimelineDropsInput) {
    const { organizationId, runId, count, at } = input;
    if (!Number.isSafeInteger(count) || count <= 0)
      throw new RangeError("Invalid timeline drop count");
    const batchId = timelineAccountingBatchId(input.batchId);
    const run = this.triggerRuns.get(runId);
    if (!isOpenTimelineRun(run, organizationId)) return undefined;
    let state = this.runTimelineStates.get(runId);
    if (state?.expiredAt != null) return undefined;
    if (state === undefined) {
      const opened = this.openTimelineForAppend(
        {
          triggerRunId: runId,
          organizationId,
          kind: "truncated",
          at,
          data: {},
          origin: "captured",
        },
        undefined,
      );
      if (opened === undefined || !("eventCount" in opened)) return undefined;
      state = opened;
    }
    return this.recordTimelineDropBatch(state, { organizationId, runId, count, at, batchId });
  }

  private recordTimelineDropBatch(state: RunTimelineState, batch: RecordRunTimelineDropsInput) {
    const { organizationId, runId, count, at, batchId } = batch;
    const batchIds = this.runTimelineAccountingBatchIds.get(runId) ?? [];
    if (batchIds.includes(batchId)) {
      const notice = this.runTimelineEvents.get(runId)?.find((event) => event.kind === "truncated");
      return notice === undefined
        ? { seq: state.eventCount, inserted: false }
        : { seq: state.eventCount, inserted: false, noticeSeq: notice.seq };
    }
    batchIds.push(batchId);
    if (batchIds.length > 16) batchIds.shift();
    this.runTimelineAccountingBatchIds.set(runId, batchIds);
    state.droppedCount += count;
    const notice = this.hasTimelineTruncationNotice(runId);
    if (state.sealedSeq !== null || notice) return { seq: state.eventCount, inserted: false };
    const seq = state.eventCount + 1;
    this.insertTimelineEvent(state, {
      triggerRunId: runId,
      organizationId,
      seq,
      kind: "truncated",
      at: new Date(at),
      stepId: "",
      data: { dropped: state.droppedCount },
    });
    return { seq, inserted: true };
  }

  private openTimelineForAppend(
    input: AppendRunTimelineEventInput,
    dedupeKey: string | undefined,
  ): RunTimelineState | AppendRunTimelineEventResult {
    const run = this.triggerRuns.get(input.triggerRunId);
    if (
      run === undefined ||
      run.organizationId !== input.organizationId ||
      run.outcome !== "accepted"
    )
      return undefined;
    if (run.payloadExpiredAt != null) return { reason: "expired" };
    const state = this.runTimelineStates.get(run.id);
    if (state?.expiredAt != null) return { reason: "expired" };
    if (state?.sealedSeq != null) {
      if (isOrdinary(input.kind)) state.droppedCount += 1;
      return { reason: "sealed" };
    }
    return this.timelineAppendTarget(run, state, input, dedupeKey);
  }

  private timelineAppendTarget(
    run: AcceptedTriggerRunRecord,
    state: RunTimelineState | undefined,
    input: AppendRunTimelineEventInput,
    dedupeKey: string | undefined,
  ): RunTimelineState | AppendRunTimelineEventResult {
    const existingSeq =
      dedupeKey === undefined ? undefined : this.runTimelineDedupe.get(run.id)?.get(dedupeKey);
    if (existingSeq !== undefined) return { seq: existingSeq, inserted: false };
    if (input.kind === "truncated") {
      const notice = this.runTimelineEvents.get(run.id)?.find((row) => row.kind === "truncated");
      if (notice !== undefined) return { seq: notice.seq, inserted: false };
    }
    if (state === undefined) {
      state = {
        triggerRunId: run.id,
        organizationId: run.organizationId,
        eventCount: 0,
        byteCount: 0,
        stepEndCount: 0,
        stepEndBytes: 0,
        stepRowsOmitted: 0,
        droppedCount: 0,
        sealedSeq: null,
        sealedAt: null,
        origin: input.origin,
        expiredAt: null,
      };
      this.runTimelineStates.set(run.id, state);
    }
    return state;
  }

  private hasTimelineTruncationNotice(runId: string): boolean {
    return this.runTimelineEvents.get(runId)?.some((event) => event.kind === "truncated") ?? false;
  }

  private dropTimelineEvent(
    state: RunTimelineState,
    input: AppendRunTimelineEventInput,
    notice: boolean,
  ): void {
    if (isOrdinary(input.kind)) state.droppedCount += 1;
    else this.refreshTimelineStepOmissions(state);
    if (!notice)
      this.insertTimelineEvent(state, {
        triggerRunId: state.triggerRunId,
        organizationId: state.organizationId,
        seq: state.eventCount + 1,
        kind: "truncated",
        at: new Date(input.at),
        stepId: "",
        data: { dropped: state.droppedCount },
      });
  }

  private insertTimelineEvent(state: RunTimelineState, event: RunTimelineEvent): void {
    const events = this.runTimelineEvents.get(state.triggerRunId) ?? [];
    events.push(event);
    this.runTimelineEvents.set(state.triggerRunId, events);
    state.eventCount = event.seq;
  }

  private refreshTimelineStepOmissions(state: RunTimelineState): void {
    let terminalCount = 0;
    for (const step of this.workflowStepRuns.values()) {
      if (
        step.triggerRunId === state.triggerRunId &&
        step.status !== "pending" &&
        step.status !== "running"
      )
        terminalCount += 1;
    }
    state.stepRowsOmitted = Math.max(state.stepRowsOmitted, terminalCount - state.stepEndCount);
  }

  async listRunTimelineEvents(
    organizationId: string,
    runId: string,
    page: { afterSeq: number; limit: number },
  ): Promise<RunTimelineEvent[]> {
    const run = this.triggerRuns.get(runId);
    if (run?.organizationId !== organizationId || run.payloadExpiredAt != null) return [];
    return structuredClone(
      (this.runTimelineEvents.get(runId) ?? [])
        .filter((event) => event.organizationId === organizationId && event.seq > page.afterSeq)
        .slice(0, Math.max(0, Math.min(5110, page.limit))),
    );
  }

  async readRunTimelineState(
    organizationId: string,
    runId: string,
  ): Promise<RunTimelineState | undefined> {
    const state = this.runTimelineStates.get(runId);
    return state?.organizationId === organizationId &&
      this.triggerRuns.get(runId)?.organizationId === organizationId
      ? structuredClone(state)
      : undefined;
  }

  async findTriggerRunForOrganization(
    organizationId: string,
    runId: string,
  ): Promise<TriggerRunRecord | undefined> {
    const run = this.triggerRuns.get(runId);
    if (run?.organizationId !== organizationId) return undefined;
    const starter = this.providerEventReceipts.get(run.providerEventReceiptId)?.startedByUserId;
    return structuredClone({
      ...run,
      ...(starter === undefined ? {} : { startedByUserId: starter }),
    });
  }

  async resolveRunForExecution(
    executionId: string,
  ): Promise<{ triggerRunId: string; organizationId: string; stepId: string } | undefined> {
    const execution = this.agentExecutions.get(executionId);
    if (execution?.workflowStepRunId === null || execution === undefined) return undefined;
    const step = this.workflowStepRuns.get(execution.workflowStepRunId);
    const run = step === undefined ? undefined : this.triggerRuns.get(step.triggerRunId);
    return run === undefined ||
      step === undefined ||
      run.organizationId !== execution.organizationId
      ? undefined
      : { triggerRunId: run.id, organizationId: run.organizationId, stepId: step.stepId };
  }

  async listUnsealedTerminalRuns(
    olderThan: Date,
    cutoff: Date,
    limit: number,
  ): Promise<AcceptedTriggerRunRecord[]> {
    return structuredClone(
      [...this.triggerRuns.values()]
        .filter((run): run is AcceptedTriggerRunRecord => {
          const state = this.runTimelineStates.get(run.id);
          return (
            run.outcome === "accepted" &&
            run.status !== "running" &&
            run.completedAt !== null &&
            run.completedAt < olderThan &&
            run.completedAt >= cutoff &&
            run.payloadExpiredAt == null &&
            state?.sealedSeq == null &&
            state?.expiredAt == null
          );
        })
        .sort(
          (left, right) =>
            left.completedAt!.getTime() - right.completedAt!.getTime() ||
            left.id.localeCompare(right.id),
        )
        .slice(0, Math.max(0, limit)),
    );
  }

  async expireRunTimelines(cutoff: Date, batch: number): Promise<number> {
    const candidates = [...this.triggerRuns.values()]
      .filter((run) => {
        if (run.status === "running" || run.completedAt === null || run.completedAt >= cutoff) {
          return false;
        }
        const state = this.runTimelineStates.get(run.id);
        const progress = this.runProgressMessages.get(run.id);
        if (progress !== undefined && progressBlocksTimelineExpiry(progress)) return false;
        return (state !== undefined && state.expiredAt === null) || progress !== undefined;
      })
      .sort(
        (left, right) =>
          left.completedAt!.getTime() - right.completedAt!.getTime() ||
          left.id.localeCompare(right.id),
      )
      .slice(0, Math.min(500, Math.max(0, Math.floor(batch))));
    for (const run of candidates) {
      this.runTimelineEvents.delete(run.id);
      this.runTimelineDedupe.delete(run.id);
      this.runTimelineAccountingBatchIds.delete(run.id);
      this.runProgressMessages.delete(run.id);
      const state = this.runTimelineStates.get(run.id);
      if (state !== undefined && state.expiredAt === null) {
        state.expiredAt = new Date(cutoff);
      }
    }
    return candidates.length;
  }

  async insertRunProgressMessageIfAbsent(
    input: InsertRunProgressMessageInput,
  ): Promise<RunProgressMessage | undefined> {
    const run = this.triggerRuns.get(input.triggerRunId);
    if (
      run?.organizationId !== input.organizationId ||
      run.outcome !== "accepted" ||
      run.payloadExpiredAt != null ||
      this.runTimelineStates.get(run.id)?.expiredAt != null
    )
      return undefined;
    const existing = this.runProgressMessages.get(run.id);
    if (existing !== undefined) return structuredClone(existing);
    const message: RunProgressMessage = {
      triggerRunId: run.id,
      organizationId: run.organizationId,
      provider: input.provider,
      state: "pending",
      externalRef: null,
      version: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastRenderedHash: null,
      lastEditAt: null,
      lastRegularAttemptAt: null,
      lastRegularReservationVersion: null,
      editCount: 0,
      failedEdits: 0,
      finalFailures: 0,
      retryAt: null,
      credentialKey: null,
      credentialRetryAt: null,
      credentialRejectedUntil: null,
      settleAt: null,
      repeatFinal: false,
      visibility: null,
      visibilityCheckedAt: null,
      failure: null,
      compensationRequestedGen: 0,
      compensationDoneGen: 0,
      compensationNotBefore: null,
      createdAt: new Date(input.now),
      updatedAt: new Date(input.now),
    };
    this.runProgressMessages.set(run.id, message);
    return structuredClone(message);
  }

  async findRunProgressMessage(
    organizationId: string,
    runId: string,
  ): Promise<RunProgressMessage | undefined> {
    const message = this.runProgressMessages.get(runId);
    return message?.organizationId === organizationId &&
      this.triggerRuns.get(runId)?.organizationId === organizationId &&
      this.triggerRuns.get(runId)?.payloadExpiredAt == null
      ? structuredClone(message)
      : undefined;
  }

  async acquireRunProgressLease(
    input: RunProgressLeaseInput,
  ): Promise<RunProgressMessage | undefined> {
    const message = this.runProgressMessages.get(input.triggerRunId);
    if (
      message?.organizationId !== input.organizationId ||
      !this.progressRunIsAvailable(input) ||
      (message.leaseOwner !== null &&
        message.leaseOwner !== input.owner &&
        message.leaseExpiresAt !== null &&
        message.leaseExpiresAt > input.now)
    )
      return undefined;
    message.leaseOwner = input.owner;
    message.leaseExpiresAt = new Date(input.now.getTime() + 60_000);
    message.version += 1;
    message.updatedAt = new Date(input.now);
    return structuredClone(message);
  }

  async updateRunProgressMessage(
    input: UpdateRunProgressMessageInput,
  ): Promise<RunProgressMessage | undefined> {
    const message = this.leasedProgressMessage(input);
    if (message === undefined) return undefined;
    const keys = [
      "state",
      "externalRef",
      "lastRenderedHash",
      "lastEditAt",
      "lastRegularAttemptAt",
      "editCount",
      "failedEdits",
      "finalFailures",
      "retryAt",
      "settleAt",
      "repeatFinal",
      "visibility",
      "visibilityCheckedAt",
      "failure",
    ] as const;
    for (const key of keys) {
      if (input.patch[key] !== undefined) {
        Object.assign(message, { [key]: structuredClone(input.patch[key]) });
      }
    }
    if (input.releaseLease !== false) {
      message.leaseOwner = null;
      message.leaseExpiresAt = null;
    }
    message.updatedAt = new Date(input.now);
    return structuredClone(message);
  }

  private leasedProgressMessage(
    input: RunProgressLeaseInput & { version: number },
  ): RunProgressMessage | undefined {
    const message = this.runProgressMessages.get(input.triggerRunId);
    if (
      message?.organizationId !== input.organizationId ||
      !this.progressRunIsAvailable(input) ||
      message.leaseOwner !== input.owner ||
      message.version !== input.version ||
      message.leaseExpiresAt === null ||
      message.leaseExpiresAt <= input.now
    )
      return undefined;
    return message;
  }

  private progressRunIsAvailable(input: RunProgressLeaseInput): boolean {
    return (
      this.triggerRuns.get(input.triggerRunId)?.organizationId === input.organizationId &&
      this.triggerRuns.get(input.triggerRunId)?.payloadExpiredAt == null
    );
  }

  async admitProgressWrite(input: AdmitProgressWriteInput): Promise<ProgressWriteAdmission> {
    const message = this.leasedProgressMessage(input);
    if (message?.state !== input.state) return { status: "lease_lost" };
    const cooldown = progressCooldownDecision(
      this.progressCredentialCooldown(input.key),
      input.now,
    );
    if (cooldown !== undefined) return cooldown;
    if (input.reservation === "create") {
      message.state = "creating";
      message.externalRef = structuredClone(input.createReference ?? null);
      message.updatedAt = new Date(input.now);
    }
    if (
      input.reservation === "regular" &&
      message.lastRegularReservationVersion !== input.version
    ) {
      message.lastRegularReservationVersion = input.version;
      message.editCount += 1;
      message.lastRegularAttemptAt = new Date(input.now);
      message.updatedAt = new Date(input.now);
    }
    return { status: "admitted" };
  }

  async readProgressCredentialCooldown(key: string): Promise<ProgressCredentialCooldown> {
    return structuredClone(this.progressCredentialCooldown(key));
  }

  private progressCredentialCooldown(key: string): ProgressCredentialCooldown {
    let retryAt: Date | null = null;
    let rejectedUntil: Date | null = null;
    for (const row of this.runProgressMessages.values()) {
      if (row.credentialKey !== key) continue;
      retryAt = laterCooldown(retryAt, row.credentialRetryAt);
      rejectedUntil = laterCooldown(rejectedUntil, row.credentialRejectedUntil);
    }
    return { retryAt, rejectedUntil };
  }

  async recordProgressCredentialCooldown(
    input: RecordProgressCredentialCooldownInput,
  ): Promise<void> {
    const row = this.runProgressMessages.get(input.triggerRunId);
    if (
      row?.organizationId !== input.organizationId ||
      this.triggerRuns.get(input.triggerRunId)?.payloadExpiredAt != null
    )
      return;
    const sameCredential = row.credentialKey === input.key;
    row.credentialKey = input.key;
    row.credentialRetryAt = laterCooldown(
      sameCredential ? row.credentialRetryAt : null,
      input.retryAt,
    );
    row.credentialRejectedUntil = laterCooldown(
      sameCredential ? row.credentialRejectedUntil : null,
      input.rejectedUntil,
    );
  }

  async listOpenRunProgressMessages(
    afterRunId: string | null,
    limit: number,
  ): Promise<RunProgressMessage[]> {
    return structuredClone(
      [...this.runProgressMessages.values()]
        .filter(
          (row) =>
            (afterRunId === null || row.triggerRunId > afterRunId) &&
            this.triggerRuns.get(row.triggerRunId)?.payloadExpiredAt == null &&
            (["pending", "active"].includes(row.state) || row.settleAt !== null),
        )
        .sort((left, right) => left.triggerRunId.localeCompare(right.triggerRunId))
        .slice(0, limit),
    );
  }

  async listRunProgressMessagesToFinish(
    now: Date,
    limit: number,
    settleThrough = now,
  ): Promise<RunProgressMessage[]> {
    return structuredClone(
      [...this.runProgressMessages.values()]
        .filter((message) => {
          const run = this.triggerRuns.get(message.triggerRunId);
          if (
            run === undefined ||
            run.organizationId !== message.organizationId ||
            run.outcome !== "accepted" ||
            run.payloadExpiredAt != null
          )
            return false;
          return this.progressMessageNeedsFinish(message, run, now, settleThrough);
        })
        .sort(
          (left, right) =>
            left.updatedAt.getTime() - right.updatedAt.getTime() ||
            left.triggerRunId.localeCompare(right.triggerRunId),
        )
        .slice(0, Math.max(0, limit)),
    );
  }

  private progressMessageNeedsFinish(
    message: RunProgressMessage,
    run: AcceptedTriggerRunRecord,
    now: Date,
    settleThrough: Date,
  ): boolean {
    const terminal = run.status !== "running";
    if (this.progressMessageNeedsSettle(message, settleThrough)) return true;
    if (this.progressMessageNeedsRepair(message, now)) return true;
    if (message.retryAt !== null && message.retryAt > now) return false;
    if (message.state === "active" && terminal) return true;
    if (message.state !== "pending") return false;
    return this.pendingProgressRunStarted(run, terminal);
  }

  private pendingProgressRunStarted(run: AcceptedTriggerRunRecord, terminal: boolean): boolean {
    if (
      terminal ||
      (this.runTimelineEvents.get(run.id) ?? []).some((event) => event.kind === "run_started")
    )
      return true;
    for (const step of this.workflowStepRuns.values()) {
      if (step.triggerRunId === run.id && step.startedAt !== null) return true;
    }
    return false;
  }

  private progressMessageNeedsSettle(message: RunProgressMessage, through: Date): boolean {
    return (
      message.state === "finished" &&
      message.settleAt !== null &&
      message.settleAt <= through &&
      (message.retryAt === null || message.retryAt <= through)
    );
  }

  private progressMessageNeedsRepair(message: RunProgressMessage, now: Date): boolean {
    const expiredLease =
      message.leaseOwner !== null &&
      message.leaseExpiresAt !== null &&
      message.leaseExpiresAt <= now;
    if (message.state === "creating") return message.leaseOwner === null || expiredLease;
    if (message.state === "active" && expiredLease) return true;
    return progressCompensationIsDue(message, now);
  }

  async requestCompensation(
    organizationId: string,
    runId: string,
    notBefore?: Date,
  ): Promise<number | undefined> {
    const message = this.runProgressMessages.get(runId);
    if (
      message?.organizationId !== organizationId ||
      this.triggerRuns.get(runId)?.organizationId !== organizationId ||
      this.triggerRuns.get(runId)?.payloadExpiredAt != null
    )
      return undefined;
    const pending = message.compensationRequestedGen > message.compensationDoneGen;
    message.compensationRequestedGen += 1;
    message.compensationNotBefore = nextCompensationNotBefore(message, pending, notBefore);
    return message.compensationRequestedGen;
  }

  async completeCompensation(
    organizationId: string,
    runId: string,
    observedGen: number,
  ): Promise<void> {
    if (!Number.isInteger(observedGen) || observedGen < 0) {
      throw new RangeError("compensation generation must be a nonnegative integer");
    }
    const message = this.runProgressMessages.get(runId);
    if (
      message?.organizationId !== organizationId ||
      this.triggerRuns.get(runId)?.organizationId !== organizationId ||
      this.triggerRuns.get(runId)?.payloadExpiredAt != null
    )
      return;
    message.compensationDoneGen = Math.max(
      message.compensationDoneGen,
      Math.min(message.compensationRequestedGen, observedGen),
    );
  }

  private pendingTerminalNotification(
    run: AcceptedTriggerRunRecord,
    terminalAt: Date,
  ): AcceptedTriggerRunRecord {
    return {
      ...run,
      terminalNotificationPendingAt: run.terminalNotificationPendingAt ?? terminalAt,
      terminalNotificationLeaseExpiresAt: null,
    };
  }

  createAcceptedTriggerRun(
    input: CreateAcceptedTriggerRunInput,
  ): Promise<{ run: AcceptedTriggerRunRecord; created: boolean }>;
  createAcceptedTriggerRun(
    input: CreateAcceptedTriggerRunInput,
    replay: "acknowledge",
  ): Promise<TriggerRunAdmission<AcceptedTriggerRunRecord>>;
  async createAcceptedTriggerRun(
    input: CreateAcceptedTriggerRunInput,
    replay?: "acknowledge",
  ): Promise<TriggerRunAdmission<AcceptedTriggerRunRecord>> {
    const { projectRuns, triggerRuns, existingId } = this.triggerRunBranchIndex(input);
    const marked = this.checkReceiptAdmission(input, existingId, replay);
    if (marked !== undefined) return marked;
    if (existingId !== undefined) {
      const existing = this.triggerRuns.get(existingId);
      if (existing === undefined)
        throw new Error(`trigger run index points at missing row: ${existingId}`);
      if (existing.outcome !== "accepted") throw new Error("trigger branch outcome conflict");
      return { run: existing, created: false };
    }
    const now = input.createdAt ?? this.options.now?.() ?? new Date();
    const run = newAcceptedTriggerRun(input, now);
    this.addOrganizationRun(run);
    if (input.replyMessage === true) {
      this.replyDeliveries.set(run.id, {
        organizationId: run.organizationId,
        runId: run.id,
        commentId: randomUUID(),
        state: "pending",
        length: null,
        hash: null,
        bindingHash: null,
        attemptedAt: null,
        failure: null,
      });
    }
    triggerRuns.set(input.configuredTriggerName, run.id);
    projectRuns.set(input.projectId, triggerRuns);
    this.triggerRunIdsByProviderEventReceipt.set(input.providerEventReceiptId, projectRuns);
    this.addInitialWorkflowSteps(run, input, now);
    return { run, created: true };
  }

  createRejectedTriggerRun(
    input: CreateRejectedTriggerRunInput,
  ): Promise<{ run: RejectedTriggerRunRecord; created: boolean }>;
  createRejectedTriggerRun(
    input: CreateRejectedTriggerRunInput,
    replay: "acknowledge",
  ): Promise<TriggerRunAdmission<RejectedTriggerRunRecord>>;
  async createRejectedTriggerRun(
    input: CreateRejectedTriggerRunInput,
    replay?: "acknowledge",
  ): Promise<TriggerRunAdmission<RejectedTriggerRunRecord>> {
    const { projectRuns, triggerRuns, existingId } = this.triggerRunBranchIndex(input);
    const marked = this.checkReceiptAdmission(input, existingId, replay);
    if (marked !== undefined) return marked;
    if (existingId !== undefined) {
      const existing = this.triggerRuns.get(existingId);
      if (existing === undefined)
        throw new Error(`trigger run index points at missing row: ${existingId}`);
      if (existing.outcome !== "rejected") throw new Error("trigger branch outcome conflict");
      return { run: existing, created: false };
    }
    const now = input.createdAt ?? this.options.now?.() ?? new Date();
    const run: RejectedTriggerRunRecord = {
      conversation: null,
      id: input.id ?? randomUUID(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      configurationRevisionId: input.configurationRevisionId,
      providerEventReceiptId: input.providerEventReceiptId,
      configuredTriggerName: input.configuredTriggerName,
      outcome: "rejected",
      status: "rejected",
      prompt: input.prompt,
      inputs: freezeEvidence(input.inputs),
      values: freezeEvidence(input.values ?? {}),
      triggerContext: freezeEvidence(input.triggerContext),
      outputContext: freezeEvidence(input.outputContext),
      rejection: freezeEvidence(input.rejection),
      createdAt: now,
      completedAt: now,
    };
    this.addOrganizationRun(run);
    triggerRuns.set(input.configuredTriggerName, run.id);
    projectRuns.set(input.projectId, triggerRuns);
    this.triggerRunIdsByProviderEventReceipt.set(input.providerEventReceiptId, projectRuns);
    return { run, created: true };
  }

  private triggerRunBranchIndex(
    input: CreateAcceptedTriggerRunInput | CreateRejectedTriggerRunInput,
  ) {
    const projectRuns =
      this.triggerRunIdsByProviderEventReceipt.get(input.providerEventReceiptId) ??
      new Map<string, Map<string, string>>();
    const triggerRuns = projectRuns.get(input.projectId) ?? new Map<string, string>();
    const existingId = triggerRuns.get(input.configuredTriggerName);
    return { projectRuns, triggerRuns, existingId };
  }

  private addInitialWorkflowSteps(
    run: AcceptedTriggerRunRecord,
    input: CreateAcceptedTriggerRunInput,
    now: Date,
  ) {
    for (const [ordinal, stepId] of input.stepIds.entries()) {
      const step: WorkflowStepRunRecord = {
        id: randomUUID(),
        triggerRunId: run.id,
        stepId,
        ordinal,
        status: "pending",
        agentExecutionId: null,
        output: null,
        failureReason: null,
        deadlineKind: null,
        deadlineAt: null,
        idleDeadlineAt: null,
        startedAt: null,
        completedAt: null,
        dispatchIntent: null,
      };
      this.workflowStepRuns.set(step.id, step);
    }
    this.workflowWakeups.set(run.id, {
      triggerRunId: run.id,
      availableAt: now,
      leaseExpiresAt: null,
      leasedBeforeClaim: false,
      waitingForDaemonId: null,
    });
  }

  private checkReceiptAdmission(
    input: CreateAcceptedTriggerRunInput | CreateRejectedTriggerRunInput,
    runId: string | undefined,
    replay: "acknowledge" | undefined,
  ) {
    const receipt = this.providerEventReceipts.get(input.providerEventReceiptId);
    if (receipt !== undefined && receipt.organizationId !== input.organizationId)
      throw new Error("provider event receipt unavailable");
    if (receipt?.payloadExpiryState == null) return undefined;
    if (replay === "acknowledge") {
      const run = runId === undefined ? undefined : this.triggerRuns.get(runId);
      return {
        created: false,
        receiptReplay: true,
        runId: run?.organizationId === input.organizationId ? run.id : undefined,
      } as const;
    }
    if (runId === undefined) throw new Error("marked receipt has no matching trigger branch");
    return undefined;
  }

  async findTriggerRunById(id: string) {
    return this.triggerRuns.get(id);
  }

  async findTriggerRunForReceipt(
    organizationId: string,
    projectId: string,
    providerEventReceiptId: string,
    triggerName: string,
  ) {
    const id = this.triggerRunIdsByProviderEventReceipt
      .get(providerEventReceiptId)
      ?.get(projectId)
      ?.get(triggerName);
    const run = id === undefined ? undefined : this.triggerRuns.get(id);
    return run?.organizationId === organizationId ? run : undefined;
  }

  async findTriggerRunsByProviderEventReceiptId(providerEventReceiptId: string) {
    const projectRuns = this.triggerRunIdsByProviderEventReceipt.get(providerEventReceiptId);
    const ids =
      projectRuns === undefined
        ? []
        : Array.from(projectRuns.values()).flatMap((triggerRuns) =>
            Array.from(triggerRuns.values()),
          );
    return ids
      .map((id) => this.triggerRuns.get(id))
      .filter((run): run is TriggerRunRecord => run !== undefined)
      .sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          left.configuredTriggerName.localeCompare(right.configuredTriggerName),
      );
  }

  async listTriggerRunsForProject(projectId: string, limit: number) {
    return [...this.triggerRuns.values()]
      .filter((run) => run.projectId === projectId)
      .sort(
        (left, right) =>
          right.createdAt.getTime() - left.createdAt.getTime() ||
          left.configuredTriggerName.localeCompare(right.configuredTriggerName),
      )
      .slice(0, limit);
  }

  async countActiveTriggerRuns(organizationId: string, projectId: string, triggerName: string) {
    let count = 0;
    for (const run of this.triggerRuns.values()) {
      if (
        run.organizationId === organizationId &&
        run.projectId === projectId &&
        run.configuredTriggerName === triggerName &&
        run.status === "running"
      )
        count += 1;
    }
    return count;
  }

  async findWorkflowStepRunById(id: string) {
    const step = this.workflowStepRuns.get(id);
    return step === undefined ? undefined : this.projectStepPayload(step);
  }

  private projectStepPayload(step: WorkflowStepRunRecord): WorkflowStepRunRecord {
    if (this.triggerRuns.get(step.triggerRunId)?.payloadExpiredAt == null) return step;
    return {
      ...step,
      output: null,
      dispatchIntent: null,
      failureReason: step.payloadSummary?.failureCode ?? null,
    };
  }

  private projectExecutionPayload(execution: AgentExecutionRecord): AgentExecutionRecord {
    if (!this.executionPayloadExpired(execution)) return execution;
    return { ...execution, result: null, triggerContext: null, outputContext: null };
  }

  private executionPayloadExpired(execution: AgentExecutionRecord): boolean {
    const step =
      execution.workflowStepRunId === null
        ? [...this.workflowStepRuns.values()].find(
            (candidate) => candidate.agentExecutionId === execution.id,
          )
        : this.workflowStepRuns.get(execution.workflowStepRunId);
    const runId =
      step?.triggerRunId ?? execution.launchRunId ?? execution.launchIntent?.triggerRunId;
    if (runId == null) return false;
    const run = this.triggerRuns.get(runId);
    return (
      run?.organizationId === execution.organizationId &&
      run.projectId === execution.projectId &&
      run.payloadExpiredAt != null
    );
  }

  async findWorkflowStepRunByTriggerRun(triggerRunId: string) {
    return (await this.listWorkflowStepRunsForTriggerRun(triggerRunId))[0];
  }

  async listWorkflowStepRunsForTriggerRun(triggerRunId: string) {
    return this.listSteps(triggerRunId).map((step) => this.projectStepPayload(step));
  }

  async findAgentExecutionByWorkflowStepRunId(stepRunId: string) {
    const execution = [...this.agentExecutions.values()].find(
      (candidate) => candidate.workflowStepRunId === stepRunId,
    );
    return execution === undefined ? undefined : this.projectExecutionPayload(execution);
  }

  async releaseWorkflowWakeup(triggerRunId: string, now: Date, claimedLease: Date, retryAt?: Date) {
    const wakeup = this.workflowWakeups.get(triggerRunId);
    if (wakeup?.leaseExpiresAt?.getTime() !== claimedLease.getTime()) return;
    wakeup.leaseExpiresAt = now;
    if (retryAt !== undefined) wakeup.availableAt = retryAt;
  }

  async deferWorkflowWakeupForDaemon(
    triggerRunId: string,
    claimedLease: Date | null,
    { daemonId, releasedAt, retryAt }: WorkflowWakeupDaemonDeferral,
  ) {
    const wakeup = this.workflowWakeups.get(triggerRunId);
    if (claimedLease === null || wakeup?.leaseExpiresAt?.getTime() !== claimedLease.getTime())
      return;
    this.workflowWakeups.set(triggerRunId, {
      ...wakeup,
      leaseExpiresAt: releasedAt,
      availableAt: retryAt,
      waitingForDaemonId: wakeupDaemonUuid(daemonId),
    });
  }

  async claimWorkflowWakeup(
    now: Date,
    leaseMs: number,
    { excludedRunIds = [], dispatchableDaemonIds = [] }: WorkflowWakeupClaimOptions = {},
  ) {
    const daemonIds = new Set(dispatchableDaemonIds.map(wakeupDaemonUuid));
    const candidate = Array.from(this.workflowWakeups.values())
      .filter(
        (wakeup) =>
          !excludedRunIds.includes(wakeup.triggerRunId) &&
          (wakeup.availableAt <= now ||
            (wakeup.waitingForDaemonId !== null && daemonIds.has(wakeup.waitingForDaemonId))) &&
          (wakeup.leaseExpiresAt === null || wakeup.leaseExpiresAt <= now),
      )
      .sort(
        (left, right) =>
          left.availableAt.getTime() - right.availableAt.getTime() ||
          left.triggerRunId.localeCompare(right.triggerRunId),
      )[0];
    if (candidate === undefined) return undefined;
    const claimed = {
      ...candidate,
      availableAt: now,
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      leasedBeforeClaim: candidate.leaseExpiresAt !== null,
      waitingForDaemonId: null,
    };
    this.workflowWakeups.set(candidate.triggerRunId, claimed);
    return claimed;
  }

  async wakeWorkflowRun(triggerRunId: string, availableAt: Date) {
    const run = this.triggerRuns.get(triggerRunId);
    if (run?.payloadExpiredAt != null || run?.status === "canceled") return;
    const current = this.workflowWakeups.get(triggerRunId);
    this.workflowWakeups.set(triggerRunId, {
      triggerRunId,
      availableAt:
        current === undefined || current.availableAt > availableAt
          ? availableAt
          : current.availableAt,
      leaseExpiresAt: null,
      leasedBeforeClaim: false,
      waitingForDaemonId: null,
    });
  }

  async deleteWorkflowWakeup(triggerRunId: string, claimedLease?: Date | null) {
    const current = this.workflowWakeups.get(triggerRunId);
    if (claimedLease != null && current?.leaseExpiresAt?.getTime() !== claimedLease.getTime()) {
      return;
    }
    this.workflowWakeups.delete(triggerRunId);
  }

  async createWorkflowStepExecution(input: WorkflowStepExecutionInput) {
    const step = (await this.listWorkflowStepRunsForTriggerRun(input.triggerRunId)).find(
      (candidate) => candidate.stepId === input.stepId && candidate.ordinal === input.ordinal,
    );
    if (step === undefined) throw new Error("workflow step run not found");
    if (step.agentExecutionId !== null) {
      return {
        stepRun: step,
        execution: await this.findAgentExecutionById(step.agentExecutionId),
        created: false,
      };
    }
    const run = this.triggerRuns.get(input.triggerRunId);
    const startedAt = input.execution.startedAt;
    if (!isRunningAcceptedWorkflowRun(run))
      return { stepRun: step, execution: undefined, created: false };
    const expiredStep = this.expireWorkflowStepBeforeStart(step, run, startedAt);
    if (expiredStep !== undefined)
      return { stepRun: expiredStep, execution: undefined, created: false };
    // Reserve before insert so denial creates no execution and replay does not charge again.
    if (input.reservation !== undefined) {
      const reserved = await this.consumeOrganizationUsage({
        organizationId: input.execution.organizationId,
        meter: input.reservation.meter,
        periodStart: input.reservation.periodStart,
        amount: 1,
        limit: input.reservation.limit,
      });
      if (reserved === undefined) {
        if (input.reservation.limit === null) {
          throw new Error("unreachable: an unlimited meter reservation cannot be denied");
        }
        const usage = await this.getOrganizationUsage(
          input.execution.organizationId,
          input.reservation.meter,
          input.reservation.periodStart,
        );
        return workflowStepReservationDenied(
          step,
          input.reservation.meter,
          input.reservation.limit,
          usage,
        );
      }
    }
    const canceled = this.canceledWorkflowStepStart(step, run.id);
    if (canceled !== undefined) return canceled;
    const { deadlineAt, idleDeadlineAt } = workflowStepExecutionDeadlines(input, run);
    const execution = await this.insertAgentExecution({
      ...input.execution,
      id: input.executionId,
      startedAt,
      deadlineAt,
      idleDeadlineAt,
      workflowStepRunId: step.id,
    });
    return this.markWorkflowStepExecutionStarted(step, run, input, execution);
  }

  private expireWorkflowStepBeforeStart(
    step: WorkflowStepRunRecord,
    run: AcceptedTriggerRunRecord,
    startedAt: Date,
  ) {
    if (run.deadlineAt <= startedAt) {
      this.timeoutWorkflowRun(run.id, startedAt);
      return this.workflowStepRuns.get(step.id) ?? step;
    }
    return undefined;
  }

  private canceledWorkflowStepStart(step: WorkflowStepRunRecord, runId: string) {
    if (this.triggerRuns.get(runId)?.status !== "canceled") return undefined;
    return {
      stepRun: this.workflowStepRuns.get(step.id) ?? step,
      execution: undefined,
      created: false as const,
    };
  }

  private markWorkflowStepExecutionStarted(
    step: WorkflowStepRunRecord,
    run: AcceptedTriggerRunRecord,
    input: WorkflowStepExecutionInput,
    execution: AgentExecutionRecord,
  ) {
    const canceled = this.canceledWorkflowStepStart(step, run.id);
    if (canceled !== undefined) return canceled;
    const updated: WorkflowStepRunRecord = {
      ...step,
      status: "running",
      agentExecutionId: execution.id,
      deadlineAt: execution.deadlineAt,
      idleDeadlineAt: execution.idleDeadlineAt,
      dispatchIntent: input.execution.launchIntent ?? step.dispatchIntent,
      startedAt: execution.startedAt,
    };
    this.workflowStepRuns.set(updated.id, updated);
    return { stepRun: updated, execution, created: true };
  }

  async linkWorkflowStepRunExecution(
    stepRunId: string,
    executionId: string,
    dispatchIntent?: LaunchMachineIntent,
  ) {
    const step = this.workflowStepRuns.get(stepRunId);
    if (step === undefined) throw new Error(`workflow step run not found: ${stepRunId}`);
    if (step.agentExecutionId !== null && step.agentExecutionId !== executionId) {
      throw new Error(`workflow step run already linked: ${stepRunId}`);
    }
    if (step.agentExecutionId === executionId) return step;
    const execution = this.agentExecutions.get(executionId);
    if (execution === undefined) throw new Error(`agent execution not found: ${executionId}`);
    const run = this.triggerRuns.get(step.triggerRunId);
    if (shouldProjectLinkedWorkflowStep(run)) return this.projectStepPayload(step);
    if (execution.launchIntentExpiredAt != null)
      throw new Error("agent execution launch intent expired");
    const updated = linkedWorkflowStep(step, execution, executionId, dispatchIntent);
    this.workflowStepRuns.set(stepRunId, updated);
    return updated;
  }

  async completeWorkflowStep(
    executionId: string,
    status: "succeeded" | "failed" | "timed_out",
    result: unknown,
    failureReason?: string,
  ) {
    const execution = await this.findAgentExecutionById(executionId);
    if (execution === undefined || execution.workflowStepRunId === null) return undefined;
    await this.completeWorkflowAgentExecution({
      executionId,
      executionStatus: execution.status === "succeeded" ? "succeeded" : "failed",
      stepStatus: status,
      result,
      stepOutput: result,
      ...(failureReason === undefined ? {} : { failureReason }),
    });
    const step = this.workflowStepRuns.get(execution.workflowStepRunId);
    if (step === undefined) return undefined;
    const run = this.triggerRuns.get(step.triggerRunId);
    return run === undefined ? undefined : { stepRun: step, run };
  }

  async completeWorkflowAgentExecution(input: WorkflowAgentCompletionInput) {
    const execution = this.readAgentExecution(input.executionId);
    if (this.executionPayloadExpired(execution) || input.abortIf?.() === true)
      return { execution: this.projectExecutionPayload(execution), transitioned: false };
    if (execution.workflowStepRunId === null) {
      return this.transitionAgentExecution(execution.id, input.executionStatus, {
        ...executionTransitionFields(input),
      });
    }
    const step = this.workflowStepRuns.get(execution.workflowStepRunId);
    if (step === undefined)
      throw new Error(`workflow step run not found: ${execution.workflowStepRunId}`);
    const run = this.readWorkflowRunForStep(step);
    const observedAt = input.observedAt ?? this.now();
    const timedOut = this.timeoutWorkflowAgentIfDue(execution, step, run, observedAt);
    if (timedOut !== undefined) return timedOut;
    return this.completeLiveWorkflowAgentExecution(execution, step, run, input);
  }

  private async completeLiveWorkflowAgentExecution(
    execution: AgentExecutionRecord,
    step: WorkflowStepRunRecord,
    run: AcceptedTriggerRunRecord,
    input: WorkflowAgentCompletionInput,
  ) {
    const transitioned =
      execution.status === "spawning" || execution.status === "running"
        ? await this.transitionAgentExecution(
            execution.id,
            input.executionStatus,
            executionTransitionFields(input),
          )
        : { execution, transitioned: false };
    if (canFinishWorkflowStep(this.triggerRuns.get(run.id), transitioned, execution)) {
      this.finishWorkflowStep(step, run, input);
    }
    return transitionWithTerminalRun(transitioned, this.triggerRuns.get(run.id));
  }

  private readWorkflowRunForStep(step: WorkflowStepRunRecord) {
    const run = this.triggerRuns.get(step.triggerRunId);
    if (run === undefined) throw new Error(`workflow trigger run not found: ${step.triggerRunId}`);
    if (run.outcome !== "accepted") throw new Error("rejected trigger run has no workflow step");
    return run;
  }

  private timeoutWorkflowAgentIfDue(
    execution: AgentExecutionRecord,
    step: WorkflowStepRunRecord,
    run: AcceptedTriggerRunRecord,
    observedAt: Date,
  ) {
    if (execution.status !== "spawning" && execution.status !== "running") return undefined;
    const deadlineKind = workflowDeadlineKind(execution, step, run, observedAt);
    if (deadlineKind === "whole_run") {
      this.timeoutWorkflowRun(run.id, observedAt);
      const terminalRun = this.triggerRuns.get(run.id);
      return transitionWithTerminalRun(
        {
          execution: this.readAgentExecution(execution.id),
          transitioned: true,
          deadlineKind,
        },
        terminalRun,
      );
    }
    if (deadlineKind === undefined) return undefined;
    const timedOut = this.timeoutWorkflowStep(execution.id, deadlineKind, observedAt);
    const terminalRun = this.triggerRuns.get(run.id);
    return transitionWithTerminalRun(timedOut, terminalRun);
  }

  private finishWorkflowStep(
    step: WorkflowStepRunRecord,
    run: TriggerRunRecord,
    input: WorkflowAgentCompletionInput,
  ): void {
    if (isCompletedWorkflowStep(step)) return;
    if (run.outcome !== "accepted") throw new Error("rejected trigger run has no workflow step");
    const now = this.options.now?.() ?? new Date();
    const updatedStep: WorkflowStepRunRecord = {
      ...step,
      status: input.stepStatus,
      ...workflowStepCompletionFields(step, input),
      completedAt: now,
    };
    this.workflowStepRuns.set(step.id, updatedStep);
    if (input.stepStatus === "succeeded") {
      if (run.status === "running") {
        this.workflowWakeups.set(run.id, {
          triggerRunId: run.id,
          availableAt: now,
          leaseExpiresAt: null,
          leasedBeforeClaim: false,
          waitingForDaemonId: null,
        });
      }
      return;
    }
    if (run.status === "running") {
      const runStatus = workflowRunFailureStatus(input);
      this.triggerRuns.set(run.id, {
        ...this.pendingTerminalNotification(run, now),
        status: runStatus,
        deadlineKind: input.deadlineKind ?? run.deadlineKind,
        failureReason: input.failureReason ?? null,
        completedAt: now,
      });
    }
    this.workflowWakeups.delete(run.id);
  }

  private timeoutWorkflowStep(
    executionId: string,
    deadlineKind: Exclude<WorkflowDeadlineKind, "whole_run">,
    now: Date,
  ): TransitionAgentExecutionResult {
    const execution = this.readAgentExecution(executionId);
    if (isTerminalAgentExecutionStatus(execution.status)) {
      return { execution, transitioned: false };
    }
    const failureReason = stepTimeoutReason(deadlineKind);
    const updatedExecution = this.timeoutAgentExecution(execution, failureReason, now);
    const step =
      execution.workflowStepRunId === null
        ? undefined
        : this.workflowStepRuns.get(execution.workflowStepRunId);
    if (step === undefined || isCompletedWorkflowStep(step)) {
      return { execution: updatedExecution, transitioned: true, deadlineKind };
    }
    const run = this.triggerRuns.get(step.triggerRunId);
    if (run === undefined || run.outcome !== "accepted") {
      return { execution: updatedExecution, transitioned: true, deadlineKind };
    }
    this.workflowStepRuns.set(step.id, {
      ...step,
      status: "timed_out",
      failureReason,
      deadlineKind,
      completedAt: now,
    });
    if (run.status === "running") {
      this.triggerRuns.set(run.id, {
        ...this.pendingTerminalNotification(run, now),
        status: "timed_out",
        deadlineKind,
        failureReason,
        completedAt: now,
      });
    }
    this.workflowWakeups.delete(run.id);
    return { execution: updatedExecution, transitioned: true, deadlineKind };
  }

  private timeoutAgentExecution(execution: AgentExecutionRecord, failureReason: string, now: Date) {
    let hubAction: AgentExecutionRecord["hubAction"] = null;
    if (execution.daemonId !== null) {
      hubAction = execution.launchIntent?.autoArchive === true ? "archive" : "interrupt";
    }
    const updatedExecution: AgentExecutionRecord = {
      ...execution,
      status: "failed",
      completedAt: now,
      result: { status: "failed", reason: failureReason },
      idleDeadlineAt: null,
      hubAction,
      hubActionCompletedAt: null,
      hubActionReadyAt: null,
      hubActionAcknowledgements: emptyHubActionAcknowledgements(),
    };
    this.agentExecutions.set(execution.id, updatedExecution);
    return updatedExecution;
  }

  private timeoutWorkflowRun(
    triggerRunId: string,
    now: Date,
  ): WorkflowDeadlineRecovery | undefined {
    const run = this.triggerRuns.get(triggerRunId);
    if (!isRunningAcceptedWorkflowRun(run)) {
      return undefined;
    }
    const executionIds: string[] = [];
    for (const step of this.workflowStepRuns.values()) {
      if (step.triggerRunId !== triggerRunId) continue;
      this.timeoutLinkedWorkflowExecution(step, now, executionIds);
      if (isUnfinishedWorkflowStep(step)) {
        this.workflowStepRuns.set(step.id, {
          ...step,
          status: "timed_out",
          failureReason: "whole_run_timeout",
          deadlineKind: "whole_run",
          completedAt: now,
        });
      }
    }
    const updatedRun: AcceptedTriggerRunRecord = {
      ...this.pendingTerminalNotification(run, now),
      status: "timed_out",
      deadlineKind: "whole_run",
      failureReason: "whole_run_timeout",
      completedAt: now,
    };
    this.triggerRuns.set(run.id, updatedRun);
    this.workflowWakeups.delete(run.id);
    return { triggerRunId: run.id, executionIds };
  }

  private timeoutLinkedWorkflowExecution(
    step: WorkflowStepRunRecord,
    now: Date,
    executionIds: string[],
  ) {
    if (step.agentExecutionId === null) return;
    const execution = this.agentExecutions.get(step.agentExecutionId);
    if (
      execution !== undefined &&
      (execution.status === "spawning" || execution.status === "running")
    ) {
      this.timeoutAgentExecution(execution, "whole_run_timeout", now);
      executionIds.push(execution.id);
    }
  }

  async recoverWorkflowDeadlines(now: Date): Promise<readonly WorkflowDeadlineRecovery[]> {
    const recoveries: WorkflowDeadlineRecovery[] = [];
    for (const run of this.triggerRuns.values()) {
      if (run.outcome !== "accepted" || run.status !== "running") continue;
      if (run.deadlineAt <= now) {
        const recovery = this.timeoutWorkflowRun(run.id, now);
        if (recovery !== undefined) recoveries.push(recovery);
        continue;
      }
      const steps = await this.listWorkflowStepRunsForTriggerRun(run.id);
      for (const step of steps) {
        const recovery = this.recoverWorkflowStepDeadline(step, run, now);
        if (recovery !== undefined) recoveries.push(recovery);
      }
    }
    return recoveries;
  }

  private recoverWorkflowStepDeadline(
    step: WorkflowStepRunRecord,
    run: AcceptedTriggerRunRecord,
    now: Date,
  ): WorkflowDeadlineRecovery | undefined {
    if (step.status !== "running") return undefined;
    const execution =
      step.agentExecutionId === null ? undefined : this.agentExecutions.get(step.agentExecutionId);
    if (execution !== undefined && isTerminalAgentExecutionStatus(execution.status))
      return undefined;
    const deadlineKind = workflowDeadlineKind(execution, step, run, now);
    if (deadlineKind === undefined || deadlineKind === "whole_run") return undefined;
    if (execution !== undefined) {
      const recovery = this.timeoutWorkflowStep(execution.id, deadlineKind, now);
      return { triggerRunId: run.id, executionIds: [recovery.execution.id] };
    }
    this.workflowStepRuns.set(step.id, {
      ...step,
      status: "timed_out",
      failureReason: stepTimeoutReason(deadlineKind),
      deadlineKind,
      completedAt: now,
    });
    this.triggerRuns.set(run.id, {
      ...this.pendingTerminalNotification(run, now),
      status: "timed_out",
      deadlineKind,
      failureReason: stepTimeoutReason(deadlineKind),
      completedAt: now,
    });
    this.workflowWakeups.delete(run.id);
    return { triggerRunId: run.id, executionIds: [] };
  }

  async markWorkflowStepSkipped(triggerRunId: string, stepId: string, reason: string) {
    const run = this.triggerRuns.get(triggerRunId);
    if (run?.outcome !== "accepted" || run.payloadExpiredAt != null) return undefined;
    const step = this.listSteps(triggerRunId).find((candidate) => candidate.stepId === stepId);
    if (step === undefined) return undefined;
    if (step.status !== "pending") return { stepRun: step, run };
    const now = this.options.now?.() ?? new Date();
    const updatedStep = {
      ...step,
      status: "skipped" as const,
      failureReason: reason,
      completedAt: now,
    };
    this.workflowStepRuns.set(step.id, updatedStep);
    this.workflowWakeups.set(run.id, {
      triggerRunId: run.id,
      availableAt: now,
      leaseExpiresAt: null,
      leasedBeforeClaim: false,
      waitingForDaemonId: null,
    });
    return { stepRun: updatedStep, run };
  }

  async startWorkflowScriptStep(input: WorkflowScriptStepStartInput) {
    const step = this.workflowStepRuns.get(input.stepRunId);
    if (step === undefined) return undefined;
    const run = this.triggerRuns.get(step.triggerRunId);
    if (step.status !== "pending" || run?.outcome !== "accepted" || run.status !== "running") {
      return { stepRun: step, started: false };
    }
    const started: WorkflowStepRunRecord = {
      ...step,
      status: "running",
      startedAt: input.startedAt,
      deadlineAt: input.deadlineAt,
      output: input.output ?? null,
    };
    this.workflowStepRuns.set(step.id, started);
    return { stepRun: started, started: true };
  }

  async updateWorkflowScriptStep(stepRunId: string, update: WorkflowScriptStepUpdate) {
    const step = this.workflowStepRuns.get(stepRunId);
    if (step === undefined || step.status !== "running") return step;
    const finished = update.status !== "running";
    const updated: WorkflowStepRunRecord = {
      ...step,
      status: update.status,
      output: update.output,
      failureReason: update.failureReason ?? null,
      completedAt: finished ? update.at : null,
    };
    this.workflowStepRuns.set(step.id, updated);
    if (finished && this.triggerRuns.get(step.triggerRunId)?.status === "running") {
      await this.wakeWorkflowRun(step.triggerRunId, update.at);
    }
    return updated;
  }

  async setWorkflowScriptStepOutput(stepRunId: string, output: unknown) {
    const step = this.workflowStepRuns.get(stepRunId);
    if (
      step === undefined ||
      step.agentExecutionId !== null ||
      this.triggerRuns.get(step.triggerRunId)?.payloadExpiredAt != null
    )
      return undefined;
    const updated: WorkflowStepRunRecord = { ...step, output };
    this.workflowStepRuns.set(step.id, updated);
    return updated;
  }

  async listWorkflowScriptStepsPendingCleanup() {
    return [...this.workflowStepRuns.values()].filter(
      (step) =>
        this.triggerRuns.get(step.triggerRunId)?.payloadExpiredAt == null &&
        scriptCleanupPending(step),
    );
  }

  async readRunStopDetails(organizationId: string, triggerRunId: string) {
    const run = this.triggerRuns.get(triggerRunId);
    if (run?.organizationId !== organizationId) return undefined;
    const steps = this.listSteps(run.id);
    const owned = this.runPayloadExecutions(run, steps);
    const retryAttemptId = run.status === "canceled" ? this.stopRetryAttempt(owned) : null;
    const targets =
      run.status === "canceled"
        ? owned.filter(
            (execution) =>
              retryAttemptId !== null && this.isRetryableStop(execution, retryAttemptId),
          )
        : owned.filter((execution) => !isTerminalAgentExecutionStatus(execution.status));
    const pending = run.status === "canceled" && stopCleanupPending(owned, steps);
    const outcomes = new Set(
      owned
        .filter(
          (execution) =>
            (isCanceledExecution(execution) || this.stopInterruptStates.has(execution.id)) &&
            execution.hubAction === "interrupt" &&
            execution.hubActionCompletedAt !== null,
        )
        .map(
          (execution) =>
            this.stopInterruptStates.get(execution.id)?.outcome ?? "delivery_unconfirmed",
        ),
    );
    const cleanupState = runStopCleanupState(run.status, pending, outcomes, steps);
    return {
      stoppedByName: null,
      cleanupState,
      coalesced: outcomes.has("coalesced"),
      retryAttemptId: pending || run.payloadExpiredAt != null ? null : retryAttemptId,
      otherAttachedRunCount: this.countStopPeerRuns(this.stopPeers(owned, targets)),
    };
  }

  private stopRetryAttempt(owned: readonly AgentExecutionRecord[]) {
    return (
      owned
        .filter((execution) => this.isRetryableStop(execution))
        .map((execution) => this.stopInterruptStates.get(execution.id)?.attemptId ?? execution.id)
        .sort()
        .at(-1) ?? null
    );
  }

  private canRepeatStop(input: {
    run: TriggerRunRecord;
    owned: readonly AgentExecutionRecord[];
    steps: readonly WorkflowStepRunRecord[];
    requested: string | undefined;
    confirmedPeerCount: number | undefined;
  }): boolean {
    const { run, owned, steps, requested, confirmedPeerCount } = input;
    return (
      requested !== undefined &&
      confirmedPeerCount !== undefined &&
      run.payloadExpiredAt == null &&
      !stopCleanupPending(owned, steps) &&
      this.stopRetryAttempt(owned) === requested
    );
  }

  private isRetryableStop(execution: AgentExecutionRecord, attemptId?: string) {
    if (!hasCompletedCanceledInterrupt(execution)) return false;
    const state = this.stopInterruptStates.get(execution.id);
    const outcome = state?.outcome ?? "delivery_unconfirmed";
    return (
      (outcome === "delivery_unconfirmed" || outcome === "target_gone") &&
      (attemptId === undefined || (state?.attemptId ?? execution.id) === attemptId)
    );
  }

  private stopPeers(
    owned: readonly AgentExecutionRecord[],
    targets: readonly AgentExecutionRecord[],
  ) {
    const sessions = new Set(
      targets.map(({ agentSessionId }) => agentSessionId).filter((id) => id !== null),
    );
    return [...this.agentExecutions.values()].filter(
      (execution) =>
        execution.agentSessionId !== null &&
        sessions.has(execution.agentSessionId) &&
        !owned.includes(execution) &&
        !isTerminalAgentExecutionStatus(execution.status),
    );
  }

  private countStopPeerRuns(peers: readonly AgentExecutionRecord[]) {
    return new Set(
      peers.map(
        (execution) =>
          this.workflowStepRuns.get(execution.workflowStepRunId ?? "")?.triggerRunId ??
          execution.launchRunId ??
          execution.id,
      ),
    ).size;
  }

  async cancelTriggerRun(input: CancelTriggerRunInput) {
    const { organizationId, triggerRunId, confirmedPeerCount, retryAttemptId } = input;
    const run = this.triggerRuns.get(triggerRunId);
    if (run?.organizationId !== organizationId) return undefined;
    const noop = { run, transitioned: false, executionIds: [] };
    if (run.status !== "running" && run.status !== "canceled") return noop;
    const now = this.now();
    const steps = [...this.workflowStepRuns.values()].filter(
      (step) => step.triggerRunId === run.id,
    );
    const owned = this.runPayloadExecutions(run, steps);
    const retrying = run.status === "canceled";
    const targets = this.selectRunStopTargets({
      run,
      owned,
      steps,
      retrying,
      confirmedPeerCount,
      retryAttemptId,
    });
    return targets === undefined
      ? noop
      : this.applyRunStop({ run, now, steps, owned, targets, retrying, confirmedPeerCount });
  }

  private selectRunStopTargets(input: {
    run: TriggerRunRecord;
    owned: readonly AgentExecutionRecord[];
    steps: readonly WorkflowStepRunRecord[];
    retrying: boolean;
    confirmedPeerCount: number | undefined;
    retryAttemptId: string | undefined;
  }) {
    const { run, owned, steps, retrying, confirmedPeerCount, retryAttemptId } = input;
    if (
      retrying &&
      !this.canRepeatStop({ run, owned, steps, requested: retryAttemptId, confirmedPeerCount })
    )
      return undefined;
    if (!retrying && retryAttemptId !== undefined) return undefined;
    return retrying
      ? owned.filter((execution) => this.isRetryableStop(execution, retryAttemptId))
      : owned.filter((execution) => !isTerminalAgentExecutionStatus(execution.status));
  }

  private applyRunStop(input: {
    run: AcceptedTriggerRunRecord;
    now: Date;
    steps: readonly WorkflowStepRunRecord[];
    owned: readonly AgentExecutionRecord[];
    targets: readonly AgentExecutionRecord[];
    retrying: boolean;
    confirmedPeerCount: number | undefined;
  }) {
    const { run, now, steps, owned, targets, retrying, confirmedPeerCount } = input;
    const peers = this.stopPeers(owned, targets);
    const peerCount = this.countStopPeerRuns(peers);
    if (confirmedPeerCount !== undefined && confirmedPeerCount !== peerCount)
      return { run, transitioned: false, executionIds: [], conflict: peerCount };
    const attempt = {
      approvedPeerIds: peers.map(({ id }) => id),
      attemptId: randomUUID(),
      requestedAt: now.toISOString(),
    };
    return retrying
      ? this.repeatRunStop(run, targets, attempt)
      : this.finishRunStop({ run, now, steps, targets, attempt });
  }

  private repeatRunStop(
    run: TriggerRunRecord,
    targets: readonly AgentExecutionRecord[],
    attempt: RunStopAttempt,
  ) {
    for (const execution of targets) {
      this.stopInterruptStates.set(execution.id, structuredClone(attempt));
      this.stopInterruptCheckedAt.delete(execution.id);
      this.setStopInterruptGeneration(
        { ...execution, hubActionCompletedAt: null },
        attempt.attemptId,
      );
    }
    return { run, transitioned: false, executionIds: targets.map(({ id }) => id) };
  }

  private finishRunStop(input: {
    run: AcceptedTriggerRunRecord;
    now: Date;
    steps: readonly WorkflowStepRunRecord[];
    targets: readonly AgentExecutionRecord[];
    attempt: RunStopAttempt;
  }) {
    const { run, now, steps, targets, attempt } = input;
    for (const step of steps) {
      if (step.status !== "pending" && step.status !== "running") continue;
      this.workflowStepRuns.set(step.id, {
        ...step,
        status: step.status === "running" ? "canceled" : "skipped",
        completedAt: now,
      });
    }
    const executionIds: string[] = [];
    for (const execution of targets) {
      this.agentExecutions.set(execution.id, {
        ...execution,
        status: "failed",
        completedAt: now,
        idleDeadlineAt: null,
        result: { status: "canceled" },
        hubAction: execution.daemonId === null ? null : "interrupt",
        hubActionCompletedAt: null,
      });
      this.stopInterruptStates.set(execution.id, structuredClone(attempt));
      executionIds.push(execution.id);
    }
    const updated = {
      ...this.pendingTerminalNotification(run, now),
      status: "canceled" as const,
      completedAt: now,
    };
    this.triggerRuns.set(run.id, updated);
    this.workflowWakeups.delete(run.id);
    return { run: updated, transitioned: true, executionIds };
  }

  async succeedTriggerRun(triggerRunId: string) {
    const run = this.triggerRuns.get(triggerRunId);
    if (run === undefined || run.outcome !== "accepted") return undefined;
    if (run.status !== "running") return { run, transitioned: false };
    const now = this.options.now?.() ?? new Date();
    const updated = {
      ...this.pendingTerminalNotification(run, now),
      status: "succeeded" as const,
      completedAt: now,
    };
    this.triggerRuns.set(run.id, updated);
    this.workflowWakeups.delete(run.id);
    return { run: updated, transitioned: true };
  }

  async failWorkflowRun(
    triggerRunId: string,
    status: "failed" | "timed_out",
    failureReason: string,
    stepId?: string,
  ) {
    const steps = await this.listWorkflowStepRunsForTriggerRun(triggerRunId);
    const run = this.triggerRuns.get(triggerRunId);
    const step =
      (stepId === undefined
        ? steps.find(isUnfinishedWorkflowStep)
        : steps.find((candidate) => candidate.stepId === stepId)) ?? steps[0];
    if (run === undefined || step === undefined) return undefined;
    if (run.status !== "running") return { stepRun: step, run, transitioned: false };
    const now = this.options.now?.() ?? new Date();
    const updatedStep = isUnfinishedWorkflowStep(step)
      ? { ...step, status, failureReason, completedAt: now }
      : step;
    if (run.outcome !== "accepted") throw new Error("rejected trigger run has no workflow step");
    const updatedRun: AcceptedTriggerRunRecord = {
      ...this.pendingTerminalNotification(run, now),
      status,
      failureReason,
      completedAt: now,
    };
    this.workflowStepRuns.set(step.id, updatedStep);
    this.triggerRuns.set(run.id, updatedRun);
    this.workflowWakeups.delete(run.id);
    return { stepRun: updatedStep, run: updatedRun, transitioned: true };
  }

  async recoverWorkflowWakeups(now: Date, excludedRunIds: readonly string[] = []) {
    for (const run of this.triggerRuns.values()) {
      if (!canRecoverWorkflowWakeup(run, now, excludedRunIds)) continue;
      const wakeup = this.workflowWakeups.get(run.id);
      const steps = await this.listWorkflowStepRunsForTriggerRun(run.id);
      const execution = (
        await Promise.all(
          steps.map(async (step) =>
            step.agentExecutionId === null
              ? undefined
              : this.findAgentExecutionById(step.agentExecutionId),
          ),
        )
      ).find(
        (candidate) =>
          candidate !== undefined &&
          (candidate.status === "spawning" || candidate.status === "running"),
      );
      const current = this.triggerRuns.get(run.id);
      if (
        current?.status === "running" &&
        current.payloadExpiredAt == null &&
        wakeup === undefined &&
        execution === undefined &&
        !this.workflowWakeups.has(run.id)
      ) {
        this.workflowWakeups.set(run.id, {
          triggerRunId: run.id,
          availableAt: now,
          leaseExpiresAt: null,
          leasedBeforeClaim: false,
          waitingForDaemonId: null,
        });
      }
    }
  }

  async claimPendingWorkflowRunTerminalNotification(
    now: Date,
    leaseMs: number,
    excludedRunIds: readonly string[] = [],
  ) {
    const candidate = Array.from(this.triggerRuns.values())
      .filter(
        (run): run is AcceptedTriggerRunRecord =>
          !excludedRunIds.includes(run.id) &&
          run.outcome === "accepted" &&
          run.status !== "running" &&
          run.payloadExpiryState == null &&
          run.terminalNotificationPendingAt !== null &&
          run.terminalNotificationDeliveredAt === null &&
          terminalNotificationDue(run, now) &&
          (run.terminalNotificationLeaseExpiresAt === null ||
            run.terminalNotificationLeaseExpiresAt <= now),
      )
      .sort((left, right) => {
        const time =
          left.terminalNotificationPendingAt!.getTime() -
          right.terminalNotificationPendingAt!.getTime();
        return time === 0 ? left.id.localeCompare(right.id) : time;
      })[0];
    if (candidate === undefined) return undefined;
    const updated = {
      ...candidate,
      terminalNotificationGeneration: (candidate.terminalNotificationGeneration ?? 0) + 1,
      terminalNotificationAttempts: (candidate.terminalNotificationAttempts ?? 0) + 1,
      terminalNotificationLeaseExpiresAt: new Date(now.getTime() + leaseMs),
    };
    this.triggerRuns.set(updated.id, updated);
    return updated;
  }

  async ownsWorkflowRunTerminalNotification(triggerRunId: string, generation: number) {
    return this.fencedTerminalNotification(triggerRunId, generation) !== undefined;
  }

  async renewWorkflowRunTerminalNotification(
    triggerRunId: string,
    generation: number,
    now: Date,
    leaseMs: number,
  ): Promise<boolean> {
    const run = this.fencedTerminalNotification(triggerRunId, generation);
    if (run === undefined) return false;
    this.triggerRuns.set(run.id, {
      ...run,
      terminalNotificationLeaseExpiresAt: new Date(now.getTime() + leaseMs),
    });
    return true;
  }

  // The ownership check and renewal fence on the claim generation alone: a lapsed lease nobody
  // re-claimed is still ours, and only a re-claim bumps the generation.
  private fencedTerminalNotification(triggerRunId: string, generation: number) {
    const run = this.triggerRuns.get(triggerRunId);
    return run?.outcome === "accepted" &&
      run.payloadExpiryState == null &&
      run.terminalNotificationGeneration === generation &&
      run.terminalNotificationDeliveredAt === null &&
      run.terminalNotificationLeaseExpiresAt !== null
      ? run
      : undefined;
  }

  async markWorkflowRunTerminalNotificationDelivered(
    triggerRunId: string,
    generation: number,
    deliveredAt: Date,
    reactionState: JsonValue | null,
  ) {
    const run = this.triggerRuns.get(triggerRunId);
    if (
      run === undefined ||
      run.outcome !== "accepted" ||
      run.payloadExpiryState != null ||
      run.terminalNotificationGeneration !== generation ||
      run.terminalNotificationLeaseExpiresAt === null ||
      run.terminalNotificationPendingAt === null ||
      run.terminalNotificationDeliveredAt !== null
    ) {
      return;
    }
    this.triggerRuns.set(run.id, {
      ...run,
      reactionState,
      terminalNotificationDeliveredAt: deliveredAt,
      terminalNotificationLeaseExpiresAt: null,
    });
  }

  async retryWorkflowRunTerminalNotification(
    triggerRunId: string,
    generation: number,
    nextAttemptAt: Date,
  ) {
    return this.settleTerminalNotificationFailure(triggerRunId, generation, nextAttemptAt, null);
  }

  async abandonWorkflowRunTerminalNotification(
    triggerRunId: string,
    generation: number,
    abandonedAt: Date,
  ) {
    return this.settleTerminalNotificationFailure(triggerRunId, generation, null, abandonedAt);
  }

  private settleTerminalNotificationFailure(
    triggerRunId: string,
    generation: number,
    nextAttemptAt: Date | null,
    abandonedAt: Date | null,
  ): boolean {
    const run = this.fencedTerminalNotification(triggerRunId, generation);
    if (run === undefined || run.terminalNotificationAbandonedAt != null) return false;
    this.triggerRuns.set(run.id, {
      ...run,
      terminalNotificationLeaseExpiresAt: null,
      terminalNotificationNextAttemptAt: nextAttemptAt,
      terminalNotificationAbandonedAt: abandonedAt,
      terminalNotificationPendingAt:
        abandonedAt === null ? run.terminalNotificationPendingAt : null,
    });
    return true;
  }

  async setWorkflowRunReactionState(triggerRunId: string, reactionState: JsonValue | null) {
    const run = this.triggerRuns.get(triggerRunId);
    if (run === undefined || run.outcome !== "accepted" || run.payloadExpiryState != null)
      return undefined;
    const updated = { ...run, reactionState };
    this.triggerRuns.set(run.id, updated);
    return updated;
  }

  async markProviderEventDropped(
    providerEventReceiptId: string,
    reason: ProviderEventDropReasonCode,
    organizationId?: string,
  ): Promise<boolean> {
    const receipt = this.providerEventReceipts.get(providerEventReceiptId);
    if (
      receipt === undefined ||
      (organizationId !== undefined && receipt.organizationId !== organizationId)
    )
      throw new Error(`provider event receipt not found: ${providerEventReceiptId}`);
    if (receipt.payloadExpiryState != null) return false;
    this.providerEventReceipts.set(providerEventReceiptId, {
      ...receipt,
      droppedReason: receipt.droppedReason ?? reason,
    });
    return true;
  }

  async acceptGitHubEvent(input: AcceptGitHubEventInput): Promise<ProviderEventAcceptance> {
    const binding = await this.findGitHubConnection(input.installationId);
    const reason = githubDropReason(input, binding);
    return this.acceptMemoryEvent({
      input,
      organizationId: binding?.organizationId,
      connectionId: binding?.id,
      resourceId: input.repositoryId === undefined ? null : String(input.repositoryId),
      reason,
    });
  }

  async acceptDiscordEvent(input: AcceptDiscordEventInput): Promise<ProviderEventAcceptance> {
    const binding = await this.findDiscordConnection(input.guildId);
    const reason = discordDropReason(input, binding);
    return this.acceptMemoryEvent({
      input,
      organizationId: binding?.organizationId,
      connectionId: binding?.id,
      resourceId: input.guildId,
      reason,
    });
  }

  async acceptSlackEvent(input: AcceptSlackEventInput): Promise<ProviderEventAcceptance> {
    const binding = await this.findSlackConnection(input.teamId);
    const reason = slackDropReason(input, binding);
    return this.acceptMemoryEvent({
      input,
      organizationId: binding?.organizationId,
      connectionId: binding?.id,
      resourceId: input.teamId,
      reason,
    });
  }

  async acceptLinearEvent(input: AcceptLinearEventInput): Promise<ProviderEventAcceptance> {
    const binding = await this.findLinearConnection(input.linearOrganizationId);
    const reason = linearDropReason(input, binding);
    return this.acceptMemoryEvent({
      input,
      organizationId: binding?.organizationId,
      connectionId: binding?.id,
      resourceId: input.projectId ?? null,
      reason,
    });
  }

  async findMarkedLinearReceipt(
    linearOrganizationId: string,
    deliveryId: string,
    signatureHash: string,
  ) {
    const connection = await this.findLinearConnection(linearOrganizationId);
    if (connection === undefined) return false;
    const id = this.findReceiptId(connection.organizationId, deliveryId, signatureHash);
    const receipt = id === undefined ? undefined : this.providerEventReceipts.get(id);
    return receipt?.provider === "linear" && receipt.payloadExpiryState != null;
  }

  async persistManualEvent(input: PersistManualEventInput): Promise<ManualEventPersistence> {
    this.assertBoundWebhookTarget(input);
    const existing = this.findReceiptId(
      input.organizationId,
      input.deliveryId,
      input.signatureHash,
    );
    if (existing !== undefined) return this.replayManualEvent(input, existing);
    return this.insertManualEvent(input);
  }

  private insertManualEvent(input: PersistManualEventInput): ManualEventPersistence {
    const project = this.projects.get(input.projectId);
    if (
      project?.organizationId !== input.organizationId ||
      project.status !== "active" ||
      project.activeConfigurationRevisionId === null
    ) {
      throw new ManualRunRejected("configuration_not_found");
    }
    const receipt = this.insertProviderEventReceipt({
      organizationId: input.organizationId,
      provider: "manual",
      connectionId: input.connectionId ?? null,
      resourceId: input.resourceId ?? null,
      input,
    });
    const route = {
      projectId: input.projectId,
      configurationRevisionId: project.activeConfigurationRevisionId,
      connectionId: input.connectionId ?? null,
      resourceId: input.resourceId ?? null,
    };
    this.providerEventReceipts.set(receipt.id, { ...receipt, acceptedRoutes: [route] });
    return acceptedManualEvent(input, receipt, route);
  }

  private replayManualEvent(
    input: PersistManualEventInput,
    existing: string,
  ): ManualEventPersistence {
    const receipt = this.providerEventReceipts.get(existing);
    if (receipt?.payloadExpiryState != null) {
      if (input.publicTriggerName !== undefined || input.boundWebhookTrigger !== undefined)
        this.validateMarkedManualReceipt(input, receipt);
      return {
        status: "duplicate",
        providerEventReceiptId: receipt.id,
        replayed: true,
        payloadExpiryState: receipt.payloadExpiryState,
      };
    }
    const route = receipt?.acceptedRoutes?.[0];
    if (receipt === undefined || route === undefined) {
      return {
        status: "duplicate" as const,
        providerEventReceiptId: existing,
        replayed: true,
      };
    }
    this.assertBoundWebhookReceipt(input, route);
    return {
      status: "accepted" as const,
      replayed: true,
      event: {
        providerEventReceiptId: receipt.id,
        organizationId: receipt.organizationId,
        projectId: route.projectId,
        configurationRevisionId: route.configurationRevisionId,
        deliveryId: receipt.deliveryId,
        source: receipt.source,
        payload: receipt.payload,
        receivedAt: receipt.receivedAt,
        connectionId: route.connectionId,
        resourceId: route.resourceId,
      },
    };
  }

  async authorizeSignedReceiptReplay(
    input: ManualReceiptReplayTarget & { organizationId: string; receiptId: string },
  ) {
    if (input.boundWebhookTrigger === undefined)
      throw new ManualRunRejected("configuration_not_found");
    this.assertBoundWebhookTarget(input);
    const receipt = this.providerEventReceipts.get(input.receiptId);
    if (receipt?.organizationId !== input.organizationId || receipt.payloadExpiryState == null)
      throw new ManualRunRejected("configuration_not_found");
    this.validateMarkedManualReceipt(input, receipt);
  }

  private validateMarkedManualReceipt(
    input: ManualReceiptReplayTarget & { organizationId: string },
    receipt: ProviderEventReceiptRecord,
  ) {
    const binding = requireManualReceiptReplayBinding(receipt, input);
    if (binding.triggerId !== null) {
      const revision = this.configurationRevisions.get(binding.configurationRevisionId);
      if (
        revision?.organizationId !== input.organizationId ||
        revision.projectId !== binding.projectId ||
        !hasBoundWebhookEvidence(revision.sourceEvidence, binding.triggerId)
      )
        throw new ManualRunRejected("configuration_not_found");
    }
  }

  private assertBoundWebhookTarget(
    input: Pick<PersistManualEventInput, "organizationId" | "projectId" | "boundWebhookTrigger">,
  ): void {
    const binding = input.boundWebhookTrigger;
    if (binding === undefined) return;
    const trigger = this.organizationTriggers.get(binding.id);
    const project = this.projects.get(input.projectId);
    if (
      trigger?.organizationId !== input.organizationId ||
      !trigger.enabled ||
      trigger.name !== binding.name ||
      trigger.runtimeProjectId !== input.projectId ||
      !this.matchesBoundWebhookProject(project, input, binding)
    ) {
      throw new ManualRunRejected("configuration_not_found");
    }
  }

  private matchesBoundWebhookProject(
    project: ProjectRecord | undefined,
    input: Pick<PersistManualEventInput, "organizationId">,
    binding: NonNullable<PersistManualEventInput["boundWebhookTrigger"]>,
  ): boolean {
    return (
      project?.organizationId === input.organizationId &&
      project.status === "active" &&
      project.activeConfigurationRevisionId === binding.configurationRevisionId &&
      hasBoundWebhookEvidence(
        this.configurationRevisions.get(binding.configurationRevisionId)?.sourceEvidence,
        binding.id,
      )
    );
  }

  private assertBoundWebhookReceipt(
    input: PersistManualEventInput,
    route: NonNullable<ProviderEventReceiptRecord["acceptedRoutes"]>[number],
  ): void {
    const binding = input.boundWebhookTrigger;
    if (binding !== undefined) {
      const pinned = this.configurationRevisions.get(route.configurationRevisionId);
      if (
        route.projectId !== input.projectId ||
        pinned?.organizationId !== input.organizationId ||
        pinned.projectId !== input.projectId ||
        !hasBoundWebhookEvidence(pinned.sourceEvidence, binding.id)
      ) {
        throw new ManualRunRejected("configuration_not_found");
      }
    }
  }

  private readonly githubInstallationSyncs = new Map<string, MemoryGitHubSync>();
  private readonly githubSyncs = new Map<number, Promise<unknown>>();

  async synchronizeGitHubInstallation<T>(
    installationId: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.githubSyncs.get(installationId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.githubSyncs.set(installationId, next);
    try {
      return await next;
    } finally {
      if (this.githubSyncs.get(installationId) === next) this.githubSyncs.delete(installationId);
    }
  }

  pendingGitHubInstallationSyncs: Database["pendingGitHubInstallationSyncs"] = async (
    owner,
    selected,
  ) => {
    if (!this.githubSyncOwnerActive(owner)) return [];
    const receipts =
      selected === undefined
        ? [...this.githubInstallationSyncs.values()]
        : [this.githubInstallationSyncs.get(selected.installationSyncId)];
    const now = new Date();
    return receipts
      .filter(
        (receipt): receipt is MemoryGitHubSync =>
          receipt !== undefined &&
          (selected === undefined || receipt.installationId === selected.installationId) &&
          receipt.providerApplicationId === owner.providerApplicationId &&
          receipt.payloadExpiredAt === null &&
          receipt.retryAt !== null &&
          receipt.retryAt <= now &&
          (receipt.connectionId !== null ||
            this.githubConnections.get(receipt.installationId)?.providerApplicationId ===
              owner.providerApplicationId),
      )
      .map((receipt) => ({
        status: "claimed" as const,
        installationSyncId: receipt.id,
        installationId: receipt.installationId,
        removeBinding: receipt.source === "github.installation",
      }));
  };

  async claimGitHubLifecycleReceipt(
    input: GitHubLifecycleReceiptClaimInput,
  ): Promise<GitHubInstallationSyncClaim> {
    const existing = [...this.githubInstallationSyncs.entries()].find(
      ([, receipt]) =>
        receipt.deliveryId === input.deliveryId || receipt.signatureHash === input.signatureHash,
    );
    if (existing !== undefined) return { status: "duplicate", installationSyncId: existing[0] };
    const connection = this.githubConnections.get(input.installationId);
    const bound =
      connection?.providerApplicationId === input.providerApplicationId ? connection : undefined;
    const id = randomUUID();
    const sync = {
      ...input,
      id,
      connectionId: bound?.id ?? null,
      retryAt: new Date(),
      settledAt: null,
      auditLink: null,
      payloadExpiredAt: null,
    };
    if (bound !== undefined) this.auditMemorySync(sync, bound);
    this.githubInstallationSyncs.set(id, sync);
    return { status: "claimed", installationSyncId: id, installationId: input.installationId };
  }

  async applyGitHubInstallationSync(
    owner: GitHubInstallationSyncOwner,
    claim: Extract<GitHubInstallationSyncClaim, { status: "claimed" }>,
    result: GitHubInstallationSyncResult,
  ): Promise<void> {
    if (!this.githubSyncOwnerActive(owner)) return;
    const receipt = this.githubInstallationSyncs.get(claim.installationSyncId);
    if (
      receipt === undefined ||
      receipt.retryAt === null ||
      receipt.payloadExpiredAt !== null ||
      receipt.providerApplicationId !== owner.providerApplicationId
    )
      return;
    const bound = this.findBoundMemorySyncConnection(receipt);
    if (bound !== undefined && bound.providerApplicationId !== owner.providerApplicationId) return;
    this.applyMemorySyncResult(receipt, bound, result);
  }

  private findBoundMemorySyncConnection(
    receipt: MemoryGitHubSync,
  ): GitHubConnectionRecord | undefined {
    const connection = this.githubConnections.get(receipt.installationId);
    return receipt.connectionId === null || receipt.connectionId === connection?.id
      ? connection
      : undefined;
  }

  private applyMemorySyncResult(
    receipt: MemoryGitHubSync,
    bound: GitHubConnectionRecord | undefined,
    result: GitHubInstallationSyncResult,
  ): void {
    if (bound === undefined) {
      if (receipt.connectionId !== null) receipt.retryAt = null;
      else if (result.status === "absent")
        this.settleMemorySync(receipt, {
          kind: this.hasAnySyncCopy(receipt, true) ? "unproven" : "none",
        });
      return;
    }
    const auditLink = this.auditMemorySync(receipt, bound);
    receipt.connectionId = bound.id;
    if (result.status === "present") {
      this.githubConnections.set(receipt.installationId, { ...bound, ...result.identity });
      this.replaceGitHubRepositorySnapshot(bound, result.repositories);
      this.settleMemorySync(receipt, auditLink);
      return;
    }
    if (result.removeBinding) this.removeMemorySyncConnection(bound);
    this.settleMemorySync(receipt, auditLink);
  }

  private auditMemorySync(
    sync: MemoryGitHubSync,
    connection: GitHubConnectionRecord,
  ): GitHubSyncAuditLink {
    const id = this.findReceiptId(connection.organizationId, sync.deliveryId, sync.signatureHash);
    const receipt =
      id === undefined
        ? this.insertProviderEventReceipt({
            organizationId: connection.organizationId,
            provider: "github",
            connectionId: connection.id,
            resourceId: null,
            input: { ...sync, dropReason: "github_lifecycle" },
          })
        : this.providerEventReceipts.get(id);
    return receipt !== undefined &&
      isExactSyncReceipt(
        { ...sync, connectionId: connection.id },
        receipt,
        connection.organizationId,
      )
      ? { kind: "receipt", receiptId: receipt.id, organizationId: receipt.organizationId }
      : { kind: "unproven" };
  }

  private settleMemorySync(sync: MemoryGitHubSync, auditLink: GitHubSyncAuditLink) {
    sync.retryAt = null;
    sync.settledAt = this.now();
    sync.auditLink = auditLink;
  }

  private githubSyncOwnerActive(owner: GitHubInstallationSyncOwner): boolean {
    const active = this.options.githubSyncOwner;
    return (
      active?.providerApplicationId === owner.providerApplicationId &&
      active.configurationVersion === owner.configurationVersion
    );
  }

  private removeMemorySyncConnection(connection: GitHubConnectionRecord) {
    this.githubConnections.delete(connection.installationId);
    for (const [key, repository] of this.githubRepositories) {
      if (repository.connectionId === connection.id) this.githubRepositories.delete(key);
    }
    for (const [projectId, source] of this.githubConfigurationSources) {
      if (source.githubConnectionId !== connection.id) continue;
      this.configurationAuthorities.set(projectId, "manual");
      this.githubConfigurationSources.delete(projectId);
    }
    for (const [projectId, attempts] of this.configurationSyncAttempts) {
      this.configurationSyncAttempts.set(
        projectId,
        attempts.map((attempt) =>
          attempt.githubConnectionId === connection.id
            ? Object.assign({}, attempt, { githubConnectionId: null })
            : attempt,
        ),
      );
    }
    for (const [projectId, routes] of this.projectTriggerRoutes) {
      this.projectTriggerRoutes.set(
        projectId,
        routes.filter((route) => route.connectionId !== connection.id),
      );
    }
  }

  private replaceGitHubRepositorySnapshot(
    connection: GitHubConnectionRecord,
    repositories: GitHubRepositorySnapshot,
  ): void {
    for (const [key, repository] of this.githubRepositories) {
      if (
        repository.connectionId === connection.id &&
        !repositories.some((item) => item.repositoryId === repository.repositoryId)
      )
        this.githubRepositories.delete(key);
    }
    this.upsertGitHubRepositories(connection.organizationId, connection.id, repositories);
  }

  retryGitHubInstallationSync(
    owner: GitHubInstallationSyncOwner,
    installationSyncId: string,
  ): Promise<void> {
    const receipt = this.githubInstallationSyncs.get(installationSyncId);
    if (
      this.githubSyncOwnerActive(owner) &&
      receipt?.providerApplicationId === owner.providerApplicationId &&
      receipt.retryAt !== null &&
      receipt.payloadExpiredAt === null
    )
      receipt.retryAt = new Date(Date.now() + 30_000);
    return Promise.resolve();
  }

  async findProviderEventReceiptByDeliveryId(
    deliveryId: string,
    organizationId?: string,
  ): Promise<ProviderEventReceiptRecord | undefined> {
    const id = this.providerEventReceiptIdsByDelivery.get(
      organizationId === undefined ? deliveryId : `${organizationId}:${deliveryId}`,
    );
    return id === undefined ? undefined : this.findProviderEventReceiptById(id);
  }

  async findProviderEventReceiptById(
    id: string,
    projection?: "metadata",
  ): Promise<ProviderEventReceiptRecord | undefined> {
    const receipt = this.providerEventReceipts.get(id);
    if (receipt === undefined) return undefined;
    return receipt.payloadExpiryState != null || projection === "metadata"
      ? { ...receipt, payload: null, acceptedRoutes: null }
      : receipt;
  }

  async findProviderEventReplayMetadata(
    organizationId: string,
    key: { id: string } | { deliveryId: string },
  ): Promise<ProviderEventReplayMetadata | undefined> {
    const id = "id" in key ? key.id : this.findReceiptId(organizationId, key.deliveryId, null);
    const receipt = id === undefined ? undefined : this.providerEventReceipts.get(id);
    if (receipt?.organizationId !== organizationId) return undefined;
    const {
      provider,
      source,
      droppedReason,
      payloadExpiryState = null,
      manualReplayBinding = null,
    } = receipt;
    return {
      id: receipt.id,
      provider,
      source,
      droppedReason,
      payloadExpiryState,
      manualReplayBinding,
    };
  }

  async insertAttachment(input: InsertAttachmentInput): Promise<AttachmentRecord> {
    const receipt = this.providerEventReceipts.get(input.providerEventReceiptId);
    if (
      receipt !== undefined &&
      (receipt.organizationId !== input.organizationId || receipt.payloadExpiryState != null)
    )
      throw new Error("attachment receipt unavailable");
    const sourceKey = attachmentSourceKey(
      input.providerEventReceiptId,
      input.provider,
      input.sourceId,
    );
    const existingId = this.attachmentIdsBySource.get(sourceKey);
    if (existingId !== undefined) return this.readAttachment(existingId);
    const attachment: AttachmentRecord = {
      id: randomUUID(),
      providerEventReceiptId: input.providerEventReceiptId,
      organizationId: input.organizationId,
      connectionId: input.connectionId,
      provider: input.provider,
      sourceId: input.sourceId,
      locator: input.locator,
      filename: input.filename,
      contentType: input.contentType ?? null,
      byteSize: input.byteSize ?? null,
      createdAt: new Date(),
    };
    this.attachments.set(attachment.id, attachment);
    this.attachmentIdsBySource.set(sourceKey, attachment.id);
    return attachment;
  }

  async findAttachmentBySource(
    providerEventReceiptId: string,
    provider: AttachmentProvider,
    sourceId: string,
  ): Promise<AttachmentRecord | undefined> {
    if (this.providerEventReceipts.get(providerEventReceiptId)?.payloadExpiryState != null)
      return undefined;
    const id = this.attachmentIdsBySource.get(
      attachmentSourceKey(providerEventReceiptId, provider, sourceId),
    );
    return id === undefined ? undefined : this.attachments.get(id);
  }

  async findAttachmentForExecution(
    executionId: string,
    attachmentId: string,
  ): Promise<AttachmentRecord | undefined> {
    const execution = this.agentExecutions.get(executionId);
    const attachment = this.attachments.get(attachmentId);
    if (execution === undefined || attachment === undefined) return undefined;
    if (execution.status !== "spawning" && execution.status !== "running") return undefined;
    if (
      this.providerEventReceipts.get(attachment.providerEventReceiptId)?.payloadExpiryState != null
    )
      return undefined;
    const triggerRun = this.findAttachmentTriggerRun(execution.workflowStepRunId);
    return execution.organizationId === attachment.organizationId &&
      triggerRun?.providerEventReceiptId === attachment.providerEventReceiptId
      ? attachment
      : undefined;
  }

  private findAttachmentTriggerRun(workflowStepRunId: string | null) {
    const stepRun =
      workflowStepRunId === null ? undefined : this.workflowStepRuns.get(workflowStepRunId);
    return stepRun === undefined ? undefined : this.triggerRuns.get(stepRun.triggerRunId);
  }

  async insertMachine(input: InsertMachineInput): Promise<MachineRecord> {
    this.organizationIds.add(input.orgId);
    const machine: MachineRecord = {
      id: randomUUID(),
      orgId: input.orgId,
      source: input.source,
      status: input.status ?? "spawning",
      startedAt: new Date(),
      terminatedAt: null,
      shutdownReason: null,
      triggerName: input.triggerName ?? null,
      triggerContext: input.triggerContext ?? null,
      specs: input.specs ?? null,
    };

    this.machines.set(machine.id, machine);
    return machine;
  }

  async findMachineById(id: string): Promise<MachineRecord | undefined> {
    return this.machines.get(id);
  }

  async findMachineForOrganization(
    organizationId: string,
    id: string,
  ): Promise<MachineRecord | undefined> {
    const machine = this.machines.get(id);
    return machine?.orgId === organizationId ? machine : undefined;
  }

  async transitionMachine(
    id: string,
    toStatus: MachineStatus,
    fields?: TerminateMachineFields,
  ): Promise<MachineRecord> {
    const machine = this.readMachine(id);
    const updated: MachineRecord = {
      ...machine,
      status: toStatus,
      terminatedAt: toStatus === "terminated" ? new Date() : machine.terminatedAt,
      shutdownReason: fields?.reason ?? machine.shutdownReason,
    };

    this.machines.set(id, updated);
    return updated;
  }

  async insertAgentExecution(input: InsertAgentExecutionInput): Promise<AgentExecutionRecord> {
    if (input.machineId !== null && !this.machines.has(input.machineId)) {
      throw new Error(`machine not found: ${input.machineId}`);
    }

    const status = input.status ?? "spawning";
    const completedAt = status === "failed" ? this.now() : null;
    const deadlineAt = input.deadlineAt ?? null;
    const idleDeadlineAt = capIdleDeadline(input.idleDeadlineAt, deadlineAt);

    const execution: AgentExecutionRecord = {
      agentSessionId: null,
      agentSessionAction: null,
      id: input.id ?? randomUUID(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      machineId: input.machineId,
      status,
      startedAt: input.startedAt ?? this.now(),
      completedAt,
      completedByAgentAt: null,
      deadlineAt,
      idleDeadlineAt,
      ...initialAgentExecutionPayload(input),
      hubAction: null,
      hubActionCompletedAt: null,
      hubActionReadyAt: null,
      hubActionAcknowledgements: emptyHubActionAcknowledgements(),
    };

    if (this.executionPayloadExpired(execution))
      throw new Error("agent execution insert returned no row");
    this.agentExecutions.set(execution.id, execution);
    this.options.onInsertAgentExecution?.(execution);
    return execution;
  }

  async insertAgentExecutionIfAbsent(
    input: InsertAgentExecutionInput & { id: string },
  ): Promise<AgentExecutionRecord | undefined> {
    if (this.agentExecutions.has(input.id)) return undefined;
    const stepId = input.workflowStepRunId;
    const runId =
      stepId == null
        ? input.launchIntent?.triggerRunId
        : this.workflowStepRuns.get(stepId)?.triggerRunId;
    if (runId !== undefined) {
      const run = this.triggerRuns.get(runId);
      if (
        run?.organizationId === input.organizationId &&
        run.projectId === input.projectId &&
        run.payloadExpiredAt != null
      )
        return undefined;
    }
    return this.insertAgentExecution(input);
  }

  async issueEnrollmentToken(input: EnrollmentTokenRecord): Promise<boolean> {
    this.enrollmentTokens.set(input.verifier, input);
    return true;
  }
  async startCliAuthorization(
    input: StartCliAuthorizationInput,
  ): Promise<CliAuthorizationRecord | undefined> {
    const now = this.options.now?.() ?? new Date();
    const active = Array.from(this.cliAuthorizations.values()).filter(
      (authorization) =>
        (authorization.status === "pending" || authorization.status === "approved") &&
        authorization.expiresAt > now,
    );
    const fingerprintCount = active.filter(
      (authorization) => authorization.fingerprintVerifier === input.fingerprintVerifier,
    ).length;
    if (fingerprintCount >= input.perFingerprintLimit || active.length >= input.globalLimit) {
      return undefined;
    }
    const authorization: MemoryCliAuthorization = {
      id: input.id,
      deviceVerifier: input.deviceVerifier,
      userCodeVerifier: input.userCodeVerifier,
      fingerprintVerifier: input.fingerprintVerifier,
      status: "pending",
      pollIntervalSeconds: input.pollIntervalSeconds,
      nextPollAt: now,
      approvedOrganizationId: null,
      approvedByUserId: null,
      credential: null,
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.lifetimeSeconds * 1_000),
    };
    this.cliAuthorizations.set(input.deviceVerifier, authorization);
    return authorization;
  }
  async inspectCliAuthorization(userCodeVerifier: string) {
    const now = this.options.now?.() ?? new Date();
    const authorization = Array.from(this.cliAuthorizations.values()).find(
      (candidate) => candidate.userCodeVerifier === userCodeVerifier,
    );
    if (authorization !== undefined && authorization.expiresAt <= now) {
      authorization.status = "expired";
    }
    if (authorization === undefined || authorization.status !== "pending") {
      return undefined;
    }
    return authorization;
  }
  async decideCliAuthorization(
    input: CliAuthorizationDecisionInput,
  ): Promise<"approved" | "denied" | "unavailable" | "forbidden"> {
    const now = this.options.now?.() ?? new Date();
    const authorization = Array.from(this.cliAuthorizations.values()).find(
      (candidate) => candidate.userCodeVerifier === input.userCodeVerifier,
    );
    if (authorization !== undefined && authorization.expiresAt <= now) {
      authorization.status = "expired";
    }
    if (authorization === undefined || authorization.status !== "pending") {
      return "unavailable";
    }
    const status = input.decision === "approve" ? "approved" : "denied";
    authorization.status = status;
    if (input.decision === "approve") {
      authorization.approvedOrganizationId = input.access.organizationId;
      authorization.approvedByUserId = input.access.userId;
    }
    return status;
  }
  async pollCliAuthorization(input: {
    deviceVerifier: string;
    credential: { id: string; prefix: string; verifier: string };
  }): Promise<CliAuthorizationPollResult> {
    const now = this.options.now?.() ?? new Date();
    const authorization = this.getCliAuthorizationForPoll(input.deviceVerifier, now);
    if (authorization === undefined || authorization.status === "expired") {
      return {
        status: "expired",
        intervalSeconds: authorization?.pollIntervalSeconds ?? 5,
      };
    }
    if (authorization.status === "denied" || authorization.status === "disclosed") {
      return {
        status: authorization.status,
        intervalSeconds: authorization.pollIntervalSeconds,
      };
    }
    return this.pollActiveCliAuthorization(authorization, input, now);
  }

  // Approval sets the organization alongside the status.
  private getCliAuthorizationForPoll(
    deviceVerifier: string,
    now: Date,
  ): MemoryCliAuthorizationForPoll | undefined;
  private getCliAuthorizationForPoll(deviceVerifier: string, now: Date) {
    const authorization = this.cliAuthorizations.get(deviceVerifier);
    if (authorization !== undefined && authorization.expiresAt <= now) {
      authorization.status = "expired";
    }
    return authorization;
  }

  private pollActiveCliAuthorization(
    authorization: MemoryCliAuthorizationForPoll,
    input: Parameters<Database["pollCliAuthorization"]>[0],
    now: Date,
  ): CliAuthorizationPollResult {
    if (authorization.nextPollAt > now) {
      authorization.pollIntervalSeconds += 5;
      authorization.nextPollAt = new Date(
        now.getTime() + authorization.pollIntervalSeconds * 1_000,
      );
      return {
        status: "slow_down",
        intervalSeconds: authorization.pollIntervalSeconds,
      };
    }
    authorization.nextPollAt = new Date(now.getTime() + authorization.pollIntervalSeconds * 1_000);
    const record: MemoryCliAuthorization = authorization;
    if (authorization.status === "approved") {
      record.credential = input.credential;
      record.status = "disclosed";
      return {
        status: "authorized",
        intervalSeconds: authorization.pollIntervalSeconds,
        organizationId: authorization.approvedOrganizationId,
      };
    }
    return {
      status: authorization.status,
      intervalSeconds: authorization.pollIntervalSeconds,
    };
  }
  async enrollDaemon(input: EnrollDaemonInput) {
    const replay = Array.from(this.daemons.values()).find((daemon) => daemon.id === input.daemonId);
    if (replay) return replay;
    const token = this.enrollmentTokens.get(input.tokenVerifier);
    if (!token || token.consumedAt || token.expiresAt <= input.now) return undefined;
    const suggestedSlug = input.suggestedSlug ?? `daemon-${input.daemonId.slice(0, 8)}`;
    const suggestedSlugTaken = Array.from(this.daemons.values()).some(
      (daemon) =>
        daemon.slug === suggestedSlug &&
        this.machines.get(daemon.machineId)?.orgId === token.organizationId,
    );
    const slug = suggestedSlugTaken
      ? `${suggestedSlug}-${input.daemonId.slice(0, 8)}`
      : suggestedSlug;
    const slugTaken = Array.from(this.daemons.values()).some(
      (daemon) =>
        daemon.slug === slug && this.machines.get(daemon.machineId)?.orgId === token.organizationId,
    );
    if (slugTaken) return { status: "slug_conflict" as const, slug };
    this.enrollmentTokens.set(input.tokenVerifier, {
      ...token,
      consumedAt: input.now,
    });
    const machine = await this.insertMachine({
      orgId: token.organizationId,
      source: { kind: "daemon", daemonId: input.daemonId },
      status: "alive",
    });
    const daemon: DaemonRecord = {
      id: input.daemonId,
      slug,
      machineId: machine.id,
      serverId: input.serverId,
      daemonPublicKey: input.daemonPublicKey,
      credentialVerifier: input.credentialVerifier,
      permissions: input.permissions,
      registeredByApiKeyId: token.issuedByApiKeyId ?? null,
      registeredByCliCredentialId: token.issuedByCliCredentialId ?? null,
      status: "active",
      presence: "offline",
      connectedAt: null,
      disconnectedAt: null,
      daemonVersion: null,
      lastCloseCode: null,
      lastCloseReason: null,
      lastSeenAt: input.now,
      createdAt: input.now,
    };
    this.daemons.set(daemon.id, daemon);
    return daemon;
  }
  async findDaemonBySlugForOrganization(organizationId: string, slug: string) {
    return Array.from(this.daemons.values()).find(
      (daemon) =>
        daemon.slug === slug && this.machines.get(daemon.machineId)?.orgId === organizationId,
    );
  }
  async findDaemonById(id: string) {
    return this.daemons.get(id);
  }
  async findDaemonForOrganization(organizationId: string, id: string) {
    const daemon = this.daemons.get(id);
    const machine = daemon === undefined ? undefined : this.machines.get(daemon.machineId);
    return machine?.orgId === organizationId ? daemon : undefined;
  }
  async listDaemonsForOrganization(organizationId: string) {
    return Array.from(this.daemons.values())
      .filter((daemon) => this.machines.get(daemon.machineId)?.orgId === organizationId)
      .sort((left, right) => left.slug.localeCompare(right.slug));
  }
  async renameDaemonForOrganization(organizationId: string, id: string, slug: string) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const daemon = await this.findDaemonForOrganization(organizationId, id);
      if (daemon === undefined) return undefined;
      const slugTaken = Array.from(this.daemons.values()).some(
        (candidate) =>
          candidate.id !== id &&
          candidate.slug === slug &&
          this.machines.get(candidate.machineId)?.orgId === organizationId,
      );
      if (slugTaken) return { status: "slug_conflict" as const, slug };
      const renamed = { ...daemon, slug };
      this.daemons.set(id, renamed);
      return renamed;
    });
  }
  async touchDaemon(id: string) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (value) this.daemons.set(id, { ...value, lastSeenAt: new Date() });
    });
  }
  async setDaemonPresence(
    id: string,
    presence: "offline" | "connected",
    connectionId?: string,
    alternateConnectionIds: readonly string[] = [],
  ) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (!value || (presence === "connected" && value.status === "revoked")) return;
      const owner = this.daemonConnectionIds.get(id);
      if (
        presence === "offline" &&
        !matchesPresenceOwner(owner, connectionId, alternateConnectionIds)
      )
        return;
      if (presence === "connected" && connectionId !== undefined) {
        this.daemonConnectionIds.set(id, connectionId);
      } else {
        this.daemonConnectionIds.delete(id);
      }
      this.daemons.set(id, {
        ...value,
        presence,
        connectedAt: presence === "connected" ? new Date() : value.connectedAt,
        disconnectedAt: presence === "offline" ? new Date() : value.disconnectedAt,
      });
    });
  }
  async recordDaemonClose(id: string, connectionId: string, close: DaemonCloseInfo) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (!value || this.daemonConnectionIds.get(id) !== connectionId) return;
      this.daemons.set(id, { ...value, lastCloseCode: close.code, lastCloseReason: close.reason });
    });
  }
  async setDaemonVersion(id: string, version: string | null) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (value) this.daemons.set(id, { ...value, daemonVersion: version });
    });
  }
  async setDaemonPermissions(id: string, permissions: string[]) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (!value || value.status !== "active") return undefined;
      const updated = { ...value, permissions: [...permissions] };
      this.daemons.set(id, updated);
      return updated;
    });
  }
  async revokeDaemon(id: string) {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const value = this.daemons.get(id);
      if (!value || value.status === "revoked") return false;
      this.daemonConnectionIds.delete(id);
      this.daemons.set(id, {
        ...value,
        status: "revoked",
        presence: "offline",
        disconnectedAt: this.now(),
      });
      await this.stopInterrupts.revoke(id);
      return true;
    });
  }
  async attachAgentToExecution(executionId: string, daemonId: string, agentId: string) {
    const value = this.readAgentExecution(executionId);
    const updated = { ...value, daemonId: daemonId, daemonAgentId: agentId };
    this.agentExecutions.set(executionId, updated);
    return this.projectExecutionPayload(updated);
  }

  async limitAgentExecutionDeadline(executionId: string, deadlineAt: Date) {
    const execution = this.readAgentExecution(executionId);
    if (isTerminalAgentExecutionStatus(execution.status)) return;
    const boundedDeadline = new Date(
      Math.min(deadlineAt.getTime(), execution.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY),
    );
    const idleDeadlineAt = capIdleDeadline(execution.idleDeadlineAt, boundedDeadline);
    this.agentExecutions.set(executionId, {
      ...execution,
      deadlineAt: boundedDeadline,
      idleDeadlineAt,
    });
    if (execution.workflowStepRunId !== null) {
      const step = this.workflowStepRuns.get(execution.workflowStepRunId);
      if (step !== undefined)
        this.workflowStepRuns.set(step.id, {
          ...step,
          deadlineAt: boundedDeadline,
          idleDeadlineAt,
        });
    }
  }

  async setAgentExecutionIdleDeadline(
    executionId: string,
    idleDeadlineAt: Date | null,
    observedAt: Date,
    processedAt: Date,
  ) {
    const execution = this.readAgentExecution(executionId);
    if (isTerminalAgentExecutionStatus(execution.status))
      return this.projectExecutionPayload(execution);
    if (
      (execution.deadlineAt !== null && execution.deadlineAt.getTime() <= processedAt.getTime()) ||
      (execution.idleDeadlineAt !== null &&
        execution.idleDeadlineAt.getTime() <= observedAt.getTime())
    ) {
      return this.projectExecutionPayload(execution);
    }
    if (this.workflowBlocksIdleDeadlineRefresh(execution.workflowStepRunId, processedAt)) {
      return this.projectExecutionPayload(execution);
    }
    const boundedIdleDeadlineAt = capIdleDeadline(idleDeadlineAt, execution.deadlineAt);
    const updated = { ...execution, idleDeadlineAt: boundedIdleDeadlineAt };
    this.agentExecutions.set(executionId, updated);
    if (execution.workflowStepRunId !== null) {
      const step = this.workflowStepRuns.get(execution.workflowStepRunId);
      if (step !== undefined) {
        this.workflowStepRuns.set(step.id, { ...step, idleDeadlineAt: boundedIdleDeadlineAt });
      }
    }
    return updated;
  }

  private workflowBlocksIdleDeadlineRefresh(
    workflowStepRunId: string | null,
    processedAt: Date,
  ): boolean {
    if (workflowStepRunId === null) return false;
    const step = this.workflowStepRuns.get(workflowStepRunId);
    const run = step === undefined ? undefined : this.triggerRuns.get(step.triggerRunId);
    return (
      step === undefined ||
      step.status !== "running" ||
      run === undefined ||
      run.status !== "running" ||
      run.deadlineAt.getTime() <= processedAt.getTime()
    );
  }

  async prepareAgentExecutionForDispatch(
    executionId: string,
    daemonId: string,
    machineId: string,
    completionTokenHash: string,
  ) {
    const execution = this.readAgentExecution(executionId);
    if (isTerminalAgentExecutionStatus(execution.status))
      return this.projectExecutionPayload(execution);
    const updated = {
      ...execution,
      daemonId,
      machineId,
      completionTokenHash: execution.completionTokenHash ?? completionTokenHash,
    };
    this.agentExecutions.set(executionId, updated);
    return updated;
  }

  async findAgentExecutionById(id: string): Promise<AgentExecutionRecord | undefined> {
    const execution = this.agentExecutions.get(id);
    return execution === undefined ? undefined : this.projectExecutionPayload(execution);
  }

  async setAgentExecutionReactionState(
    executionId: string,
    reactionState: JsonValue | null,
  ): Promise<AgentExecutionRecord> {
    const execution = this.readAgentExecution(executionId);
    if (this.executionPayloadExpired(execution)) return this.projectExecutionPayload(execution);
    const updated = { ...execution, reactionState };
    this.agentExecutions.set(executionId, updated);
    return updated;
  }
  async findAgentExecutionForOrganization(
    organizationId: string,
    id: string,
  ): Promise<AgentExecutionRecord | undefined> {
    const execution = this.agentExecutions.get(id);
    if (execution === undefined) return undefined;
    const machine =
      execution.machineId === null ? undefined : this.machines.get(execution.machineId);
    return machine?.orgId === organizationId || execution.organizationId === organizationId
      ? this.projectExecutionPayload(execution)
      : undefined;
  }
  async findAgentExecutionForProject(projectId: string, id: string) {
    const execution = this.agentExecutions.get(id);
    return execution?.projectId === projectId ? this.projectExecutionPayload(execution) : undefined;
  }
  async updateTriggerRunValues(triggerRunId: string, values: unknown): Promise<TriggerRunRecord> {
    const run = this.triggerRuns.get(triggerRunId);
    if (run === undefined) throw new Error(`trigger run not found: ${triggerRunId}`);
    if (run.payloadExpiredAt != null) return run;
    const updated = { ...run, values: freezeEvidence(values) };
    this.triggerRuns.set(triggerRunId, updated);
    return updated;
  }

  async listProjectActivityRuns(
    projectId: string,
    limit: number,
  ): Promise<ProjectActivityRunListRecord[]> {
    return (await this.listTriggerRunsForProject(projectId, limit)).flatMap((run) => {
      const record = this.activityListRecord(run);
      return record === undefined ? [] : [record];
    });
  }

  private activityListRecord(run: TriggerRunRecord): ProjectActivityRunListRecord | undefined {
    const receipt = this.providerEventReceipts.get(run.providerEventReceiptId);
    if (receipt === undefined) return undefined;
    const payload =
      run.payloadExpiredAt == null && receipt.payloadExpiryState == null ? receipt.payload : null;
    const actor =
      receipt.source === "webhook.received" &&
      payload !== null &&
      typeof payload === "object" &&
      "actor" in payload &&
      typeof payload.actor === "string"
        ? payload.actor
        : undefined;
    return {
      run,
      receipt: toProviderEventReceiptRecordSummary(receipt),
      ...(actor === undefined ? {} : { webhookActor: actor }),
    };
  }

  async listOrganizationActivityPage(
    organizationId: string,
    scopes: readonly ActivityRunScope[] | "all",
    request: ActivityRunPageRequest,
  ): Promise<ActivityRunPageRecord> {
    if (scopes === "all") throw new Error("organization-wide run pages need a real database");
    const { createdSince, provider, status } = request;
    const statuses = status === undefined ? undefined : runStatusesFor(status);
    const records = [...this.triggerRuns.values()]
      .filter(
        (run) =>
          run.organizationId === organizationId &&
          (statuses === undefined || statuses.has(run.status)) &&
          (createdSince === undefined || run.createdAt >= createdSince) &&
          scopes.some(
            ({ projectId, triggerName }) =>
              projectId === run.projectId &&
              (triggerName === undefined || triggerName === run.configuredTriggerName),
          ),
      )
      .flatMap((run) => this.activityListRecord(run) ?? [])
      .filter(({ receipt }) => {
        const sourceProvider =
          receipt.provider === "manual" && receipt.source === "webhook.received"
            ? "webhook"
            : receipt.provider;
        return (
          receipt.organizationId === organizationId &&
          (provider === undefined || sourceProvider === provider)
        );
      })
      .sort((left, right) => compareRunsNewestFirst(runOrder(left.run), runOrder(right.run)));
    const page = sliceActivityRuns(records, request);
    const first = page[0]?.run;
    const last = page.at(-1)?.run;
    const key = (run: { createdAt: Date; id: string }) => ({
      createdAt: run.createdAt.toISOString(),
      id: run.id,
    });
    return {
      records: page,
      older:
        last !== undefined &&
        records.some(({ run }) => compareRunsNewestFirst(runOrder(run), runOrder(last)) > 0)
          ? key(last)
          : null,
      newer: first !== undefined && records[0] !== page[0] ? key(first) : null,
    };
  }

  async findProjectActivityRun(projectId: string, runId: string) {
    const run = this.triggerRuns.get(runId);
    if (run === undefined || run.projectId !== projectId) return undefined;
    const receipt = this.providerEventReceipts.get(run.providerEventReceiptId);
    if (receipt === undefined) return undefined;
    return {
      run,
      receipt:
        run.payloadExpiredAt == null && receipt.payloadExpiryState == null
          ? receipt
          : { ...receipt, payload: null, acceptedRoutes: null },
      steps: await this.listWorkflowStepRunsForTriggerRun(run.id),
    };
  }

  async findOrganizationActivityRun(organizationId: string, runId: string) {
    const run = this.triggerRuns.get(runId);
    if (run === undefined || run.organizationId !== organizationId) return undefined;
    const receipt = this.providerEventReceipts.get(run.providerEventReceiptId);
    if (receipt === undefined || receipt.organizationId !== organizationId) return undefined;
    return {
      run,
      receipt:
        run.payloadExpiredAt == null && receipt.payloadExpiryState == null
          ? receipt
          : { ...receipt, payload: null, acceptedRoutes: null },
      steps: await this.listWorkflowStepRunsForTriggerRun(run.id),
    };
  }

  private listSteps(triggerRunId: string): WorkflowStepRunRecord[] {
    return [...this.workflowStepRuns.values()]
      .filter((step) => step.triggerRunId === triggerRunId)
      .sort((left, right) => left.ordinal - right.ordinal);
  }

  async beginAgentExecutionOutput(
    executionId: string,
    outputType: string,
    maxOutputs: number | undefined,
    startedAt: Date,
  ): Promise<AgentExecutionOutputAttempt | undefined> {
    const execution = this.agentExecutions.get(executionId);
    if (
      execution === undefined ||
      (maxOutputs !== undefined && maxOutputs < 1) ||
      (execution.status !== "spawning" && execution.status !== "running")
    ) {
      return undefined;
    }
    const activeAttempts = Object.values(execution.outputDeliveryAttempts).filter(
      (attempt) =>
        attempt.outputType === outputType &&
        attempt.status === "pending" &&
        attempt.leaseExpiresAt > startedAt,
    ).length;
    if (
      maxOutputs !== undefined &&
      (execution.outputEmissions[outputType] ?? 0) + activeAttempts >= maxOutputs
    ) {
      return undefined;
    }
    const attempt: AgentExecutionOutputAttempt = {
      id: randomUUID(),
      outputType,
      status: "pending",
      startedAt,
      leaseExpiresAt: new Date(startedAt.getTime() + OUTPUT_ATTEMPT_LEASE_MS),
      completedAt: null,
    };
    this.agentExecutions.set(executionId, {
      ...execution,
      outputDeliveryAttempts: {
        ...execution.outputDeliveryAttempts,
        [attempt.id]: attempt,
      },
    });
    return attempt;
  }

  async completeAgentExecutionOutput(
    executionId: string,
    attemptId: string,
    completedAt: Date,
  ): Promise<AgentExecutionRecord | undefined> {
    const execution = this.agentExecutions.get(executionId);
    if (execution === undefined) return undefined;
    const attempt = execution.outputDeliveryAttempts[attemptId];
    if (attempt === undefined) return undefined;
    if (attempt.status === "succeeded") return this.projectExecutionPayload(execution);
    if (attempt.status !== "pending" || attempt.leaseExpiresAt <= completedAt) {
      if (attempt.status === "pending" && attempt.leaseExpiresAt <= completedAt) {
        this.agentExecutions.set(executionId, {
          ...execution,
          outputDeliveryAttempts: {
            ...execution.outputDeliveryAttempts,
            [attemptId]: { ...attempt, status: "failed", completedAt: null },
          },
        });
      }
      return undefined;
    }
    const count = execution.outputEmissions[attempt.outputType] ?? 0;
    const updated: AgentExecutionRecord = {
      ...execution,
      outputEmissions: { ...execution.outputEmissions, [attempt.outputType]: count + 1 },
      outputDeliveryAttempts: {
        ...execution.outputDeliveryAttempts,
        [attemptId]: { ...attempt, status: "succeeded", completedAt },
      },
    };
    this.agentExecutions.set(executionId, updated);
    return this.projectExecutionPayload(updated);
  }

  async failAgentExecutionOutput(
    executionId: string,
    attemptId: string,
    _failedAt: Date,
  ): Promise<boolean> {
    const execution = this.agentExecutions.get(executionId);
    const attempt = execution?.outputDeliveryAttempts[attemptId];
    if (execution === undefined || attempt === undefined || attempt.status !== "pending") {
      return false;
    }
    this.agentExecutions.set(executionId, {
      ...execution,
      outputDeliveryAttempts: {
        ...execution.outputDeliveryAttempts,
        [attemptId]: { ...attempt, status: "failed", completedAt: null },
      },
    });
    return true;
  }

  async transitionAgentExecution(
    id: string,
    toStatus: AgentExecutionStatus,
    fields: TransitionAgentExecutionFields = {},
  ): Promise<TransitionAgentExecutionResult> {
    const execution = this.readAgentExecution(id);
    if (isTerminalAgentExecutionStatus(execution.status) || fields.abortIf?.() === true) {
      return { execution: this.projectExecutionPayload(execution), transitioned: false };
    }
    if (agentExecutionDeadlineConditionFailed(execution, fields.deadlineCondition)) {
      return { execution, transitioned: false };
    }

    const updated = this.applyAgentExecutionTransition(execution, toStatus, fields);
    this.agentExecutions.set(id, updated);
    return { execution: updated, transitioned: true };
  }

  private applyAgentExecutionTransition(
    execution: AgentExecutionRecord,
    toStatus: AgentExecutionStatus,
    fields: TransitionAgentExecutionFields,
  ): AgentExecutionRecord {
    let hubActionCompletedAt = execution.hubActionCompletedAt;
    let hubActionReadyAt = execution.hubActionReadyAt;
    if (fields.hubAction !== undefined) {
      hubActionCompletedAt = fields.hubAction === null ? this.now() : null;
      hubActionReadyAt = null;
    }
    return {
      ...execution,
      status: toStatus,
      completedAt: isTerminalAgentExecutionStatus(toStatus) ? this.now() : execution.completedAt,
      completedByAgentAt:
        fields.completedByAgent === true && toStatus === "succeeded"
          ? this.now()
          : execution.completedByAgentAt,
      result: fields.result !== undefined ? fields.result : execution.result,
      idleDeadlineAt: isTerminalAgentExecutionStatus(toStatus) ? null : execution.idleDeadlineAt,
      hubAction: fields.hubAction === undefined ? execution.hubAction : fields.hubAction,
      hubActionCompletedAt,
      hubActionReadyAt,
    };
  }

  async findRunningAgentExecutionsForMachine(machineId: string): Promise<AgentExecutionRecord[]> {
    return Array.from(this.agentExecutions.values()).filter(
      (execution) =>
        execution.machineId === machineId &&
        (execution.status === "spawning" || execution.status === "running"),
    );
  }

  async findPendingAgentExecutions(): Promise<AgentExecutionRecord[]> {
    return Array.from(this.agentExecutions.values()).filter(
      (execution) => execution.status === "spawning" || execution.status === "running",
    );
  }

  async findPendingHubActions(
    daemonId?: string,
    scope?: PendingHubActionScope,
  ): Promise<AgentExecutionRecord[]> {
    const pending = Array.from(this.agentExecutions.values()).filter(
      (execution) =>
        execution.hubAction !== null &&
        execution.hubActionCompletedAt === null &&
        (daemonId === undefined || execution.daemonId === daemonId),
    );
    if (scope === undefined) return pending;
    const isStop = (execution: AgentExecutionRecord) =>
      execution.hubAction === "interrupt" && isCanceledExecution(execution);
    const checked = (execution: AgentExecutionRecord) =>
      this.stopInterruptCheckedAt.get(execution.id) ?? 0;
    if (scope.kind === "ordinary") return pending.filter((execution) => !isStop(execution));
    return pending
      .filter(isStop)
      .sort((a, b) => checked(a) - checked(b))
      .slice(0, scope.limit);
  }

  async markAgentExecutionHubActionReady(
    executionId: string,
    observedAt = this.now(),
  ): Promise<AgentExecutionRecord | undefined> {
    const execution = this.agentExecutions.get(executionId);
    if (
      execution === undefined ||
      execution.status !== "succeeded" ||
      execution.completedByAgentAt === null ||
      execution.hubAction !== "archive" ||
      execution.hubActionCompletedAt !== null ||
      execution.hubActionReadyAt !== null ||
      !hasCompletedHubActionAcknowledgements(execution.hubActionAcknowledgements)
    ) {
      return undefined;
    }
    const updated = { ...execution, hubActionReadyAt: observedAt };
    this.agentExecutions.set(executionId, updated);
    return updated;
  }

  async recordAgentExecutionHubAcknowledgement(
    executionId: string,
    acknowledgement: AgentExecutionHubAcknowledgementInput,
  ): Promise<AgentExecutionRecord | undefined> {
    const execution = this.agentExecutions.get(executionId);
    if (execution === undefined) return undefined;
    if (acknowledgement.kind === "finish_execution" && execution.launchIntentExpiredAt != null)
      return undefined;
    const current = execution.hubActionAcknowledgements;
    const updatedAcknowledgements: AgentExecutionHubAcknowledgements = {
      ...current,
    };
    if (acknowledgement.kind === "terminal") {
      if (
        updatedAcknowledgements.terminalAt === null ||
        acknowledgement.observedAt.getTime() > updatedAcknowledgements.terminalAt.getTime()
      ) {
        updatedAcknowledgements.terminalAt = acknowledgement.observedAt;
      }
    } else if (acknowledgement.kind === "idle") {
      if (
        updatedAcknowledgements.idleAt === null ||
        acknowledgement.observedAt.getTime() > updatedAcknowledgements.idleAt.getTime()
      ) {
        updatedAcknowledgements.idleAt = acknowledgement.observedAt;
      }
    } else {
      applyFinishExecutionAcknowledgement(updatedAcknowledgements, acknowledgement);
    }
    const updated = { ...execution, hubActionAcknowledgements: updatedAcknowledgements };
    this.agentExecutions.set(executionId, updated);
    return this.projectExecutionPayload(updated);
  }

  async completeHubAction(executionId: string, action: "interrupt" | "archive"): Promise<boolean> {
    const execution = this.readAgentExecution(executionId);
    if (execution.hubAction !== action || execution.hubActionCompletedAt !== null) return false;
    this.agentExecutions.set(executionId, {
      ...execution,
      hubActionCompletedAt: new Date(),
    });
    return true;
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    if (
      Array.from(this.projects.values()).some(
        (project) => project.organizationId === input.organizationId && project.slug === input.slug,
      )
    ) {
      throw new ProjectSlugConflictError();
    }
    const now = new Date();
    const project: ProjectRecord = {
      id: randomUUID(),
      organizationId: input.organizationId,
      name: input.name,
      slug: input.slug,
      status: "active",
      createdByUserId: input.createdByUserId,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      activeConfigurationRevisionId: null,
    };
    this.organizationIds.add(input.organizationId);
    this.projects.set(project.id, project);
    this.configurationAuthorities.set(project.id, "manual");
    return project;
  }

  async restoreProject(organizationId: string, projectId: string): Promise<ProjectRecord> {
    const project = this.projects.get(projectId);
    if (project === undefined || project.organizationId !== organizationId) {
      throw new Error("project not found");
    }
    const restored: ProjectRecord = {
      ...project,
      status: "active",
      archivedAt: null,
      updatedAt: new Date(),
    };
    this.projects.set(projectId, restored);
    return restored;
  }

  async getOrganizationEntitlements(
    organizationId: string,
  ): Promise<OrganizationEntitlementsRecord | undefined> {
    return this.organizationEntitlements.get(organizationId);
  }

  async stampOrganizationEntitlements(
    input: StampOrganizationEntitlementsInput,
  ): Promise<OrganizationEntitlementsRecord> {
    const existing = this.organizationEntitlements.get(input.organizationId);
    // Idempotent: an identical granted template and plan provenance is a no-op — no timestamp
    // bump, no duplicate audit row — mirroring the Postgres conditional stamp.
    if (
      existing !== undefined &&
      existing.planId === input.planId &&
      existing.planVersion === input.planVersion &&
      JSON.stringify(existing.granted) === JSON.stringify(input.granted)
    ) {
      return existing;
    }
    const now = this.now();
    const record: OrganizationEntitlementsRecord = {
      organizationId: input.organizationId,
      granted: input.granted,
      overrides: existing?.overrides ?? {},
      planId: input.planId,
      planVersion: input.planVersion,
      stampedAt: now,
      updatedAt: now,
    };
    this.organizationEntitlements.set(input.organizationId, record);
    this.recordEntitlementChange({
      organizationId: input.organizationId,
      actor: input.actor,
      source: input.source,
      before: existing === undefined ? null : entitlementSnapshot(existing),
      after: entitlementSnapshot(record),
      reason: input.reason,
    });
    return record;
  }

  async overrideOrganizationEntitlements(
    input: OverrideOrganizationEntitlementsInput,
  ): Promise<OrganizationEntitlementsRecord> {
    const existing = this.organizationEntitlements.get(input.organizationId);
    if (existing === undefined) {
      throw new Error(`organization has no entitlements record: ${input.organizationId}`);
    }
    // Merge the patch against the current row, mirroring the Postgres locked-row merge. No await
    // between read and write, so concurrent overrides cannot interleave and lose keys.
    const overrides = mergeOverrides(
      entitlementOverridesSchema.parse(existing.overrides),
      input.patch,
    );
    const record: OrganizationEntitlementsRecord = {
      ...existing,
      overrides,
      updatedAt: this.now(),
    };
    this.organizationEntitlements.set(input.organizationId, record);
    this.recordEntitlementChange({
      organizationId: input.organizationId,
      actor: input.actor,
      source: "override",
      before: entitlementSnapshot(existing),
      after: entitlementSnapshot(record),
      reason: input.reason,
    });
    return record;
  }

  async clearOrganizationEntitlementsOverride(
    input: ClearOrganizationEntitlementsOverrideInput,
  ): Promise<OrganizationEntitlementsRecord> {
    const existing = this.organizationEntitlements.get(input.organizationId);
    if (existing === undefined) {
      throw new Error(`organization has no entitlements record: ${input.organizationId}`);
    }
    // Drop the key from the current row, mirroring the Postgres locked-row clear. No await
    // between read and write, so a concurrent override cannot interleave.
    const overrides = clearOverrideKey(
      entitlementOverridesSchema.parse(existing.overrides),
      input.key,
    );
    const record: OrganizationEntitlementsRecord = {
      ...existing,
      overrides,
      updatedAt: this.now(),
    };
    this.organizationEntitlements.set(input.organizationId, record);
    this.recordEntitlementChange({
      organizationId: input.organizationId,
      actor: input.actor,
      source: "override",
      before: entitlementSnapshot(existing),
      after: entitlementSnapshot(record),
      reason: input.reason,
    });
    return record;
  }

  async listEntitlementChanges(
    organizationId: string,
    limit: number,
  ): Promise<EntitlementChangeRecord[]> {
    return this.entitlementChanges
      .filter((change) => change.organizationId === organizationId)
      .slice(-limit)
      .toReversed();
  }

  private recordEntitlementChange(
    input: Omit<EntitlementChangeRecord, "id" | "actorName" | "createdAt">,
  ): void {
    this.entitlementChanges.push({
      ...input,
      id: randomUUID(),
      actorName: null,
      createdAt: this.now(),
    });
  }

  async consumeOrganizationUsage(
    input: ConsumeOrganizationUsageInput,
  ): Promise<OrganizationUsageRecord | undefined> {
    // No `await` between read and write, so this is as atomic as the single-statement
    // Postgres upsert it mirrors: nothing can interleave on Node's single thread.
    const key = usageKey(input.organizationId, input.meter, input.periodStart);
    const existing = this.organizationUsage.get(key);
    const used = (existing?.used ?? 0) + input.amount;
    if (input.limit !== null && used > input.limit) return undefined;
    const record: OrganizationUsageRecord = {
      organizationId: input.organizationId,
      meter: input.meter,
      periodStart: input.periodStart,
      used,
    };
    this.organizationUsage.set(key, record);
    return record;
  }

  async getOrganizationUsage(
    organizationId: string,
    meter: string,
    periodStart: Date,
  ): Promise<OrganizationUsageRecord | undefined> {
    return this.organizationUsage.get(usageKey(organizationId, meter, periodStart));
  }

  async syncBillingPlan(input: SyncBillingPlanInput): Promise<BillingPlanRecord> {
    const record: BillingPlanRecord = {
      id: input.id,
      slug: input.slug,
      name: input.name,
      template: input.template,
      templateHash: input.templateHash,
      marketing: input.marketing,
      active: input.active,
      syncedAt: this.now(),
      prices: input.prices.map((price) => ({ ...price, planId: input.id })),
    };
    this.billingPlans.set(input.id, record);
    return record;
  }

  async deactivateBillingPlansExcept(activeIds: readonly string[]): Promise<void> {
    const keep = new Set(activeIds);
    for (const [id, plan] of this.billingPlans) {
      if (!keep.has(id) && plan.active) this.billingPlans.set(id, { ...plan, active: false });
    }
  }

  async listBillingPlans(): Promise<BillingPlanRecord[]> {
    return Array.from(this.billingPlans.values());
  }

  async reconcileOrganizationBilling(
    input: ReconcileOrganizationBillingInput,
  ): Promise<OrganizationBillingCustomerRecord> {
    const record: OrganizationBillingCustomerRecord = {
      organizationId: input.organizationId,
      stripeCustomerId: input.stripeCustomerId,
      updatedAt: this.now(),
    };
    this.organizationBillingCustomers.set(input.organizationId, record);
    // No await between the two writes, so on Node's single thread the mirror and the stamp land
    // together — the in-memory stand-in for the Postgres transaction that couples them.
    if (input.stamp !== undefined) {
      await this.stampOrganizationEntitlements({
        organizationId: input.organizationId,
        ...input.stamp,
      });
    }
    return record;
  }

  private readonly authorityRecords = new Map<string, ExecutionAuthorityRecord>();
  private readonly authorityLeases = new Map<string, ExecutionCredentialLease>();
  readonly executionAuthority: ExecutionAuthorityStore = {
    executions: async () => [...this.authorityRecords.keys()],
    read: async (id) => structuredClone(this.authorityRecords.get(id)),
    commit: async (record) => {
      if (!this.authorityRecords.has(record.executionId))
        this.authorityRecords.set(record.executionId, structuredClone(record));
      return structuredClone(this.authorityRecords.get(record.executionId)!);
    },
    remove: async (id) => {
      this.authorityRecords.delete(id);
    },
    leases: async (executionId) =>
      structuredClone(
        [...this.authorityLeases.values()].filter(
          (lease) => executionId === undefined || lease.executionId === executionId,
        ),
      ),
    saveLease: async (lease) => {
      this.authorityLeases.set(lease.id, structuredClone(lease));
    },
    removeLease: async (id) => {
      this.authorityLeases.delete(id);
    },
  };

  private readonly agentSessions = new Map<string, AgentSessionRecord>();
  private readonly agentSessionCreatedAt = new Map<string, Date>();
  async findAgentSession(id: string) {
    return structuredClone(this.agentSessions.get(id));
  }
  async findAgentSessionByKey(projectId: string, key: string) {
    return structuredClone(
      [...this.agentSessions.values()].find(
        (session) => session.projectId === projectId && session.continuationKey === key,
      ),
    );
  }
  async saveAgentSession(session: AgentSessionRecord): Promise<void> {
    const current = this.agentSessions.get(session.id);
    if (current === undefined) this.agentSessionCreatedAt.set(session.id, new Date());
    if (current?.optionsReducedAt != null) {
      if (session.continuationKey === null) {
        this.agentSessions.set(session.id, { ...current, continuationKey: null });
      }
      return;
    }
    this.agentSessions.set(session.id, structuredClone(session));
  }
  async attachExecutionToSession(
    executionId: string,
    sessionId: string,
    action?: AgentSessionAction,
  ): Promise<void> {
    const execution = this.agentExecutions.get(executionId);
    const session = this.agentSessions.get(sessionId);
    if (
      !execution ||
      !session ||
      execution.launchIntentExpiredAt != null ||
      execution.projectId !== session.projectId ||
      execution.organizationId !== session.organizationId ||
      (execution.agentSessionId !== null && execution.agentSessionId !== sessionId)
    ) {
      throw new Error("Agent session does not belong to this execution");
    }
    this.agentExecutions.set(executionId, {
      ...execution,
      agentSessionId: sessionId,
      agentSessionAction: execution.agentSessionAction ?? action ?? null,
    });
  }
  async listAgentSessionExecutions(sessionId: string): Promise<AgentExecutionRecord[]> {
    return [...this.agentExecutions.values()]
      .filter((execution) => execution.agentSessionId === sessionId)
      .sort(
        (left, right) =>
          left.startedAt.getTime() - right.startedAt.getTime() || left.id.localeCompare(right.id),
      )
      .map((execution) => this.projectExecutionPayload(execution));
  }

  async withAdvisoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // Node runs one callback at a time, so a per-key promise chain is a faithful in-memory
    // stand-in for the Postgres advisory lock: same-key sections run strictly in sequence.
    const previous = this.advisoryLocks.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const held = previous.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    this.advisoryLocks.set(key, held);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.advisoryLocks.get(key) === held) this.advisoryLocks.delete(key);
    }
  }

  async getOrganizationBillingCustomer(
    organizationId: string,
  ): Promise<OrganizationBillingCustomerRecord | undefined> {
    return this.organizationBillingCustomers.get(organizationId);
  }

  async listProjectsForOrganization(organizationId: string) {
    const runtimeProjects = new Set(
      Array.from(this.organizationTriggers.values()).map(
        ({ runtimeProjectId }) => runtimeProjectId,
      ),
    );
    return Array.from(this.projects.values()).filter(
      (project) =>
        project.organizationId === organizationId &&
        project.status === "active" &&
        !runtimeProjects.has(project.id),
    );
  }

  async listPendingProjectTriggerMigrations(): Promise<PendingProjectTriggerMigration[]> {
    const runtimeProjects = new Set(
      Array.from(this.organizationTriggers.values()).map(
        ({ runtimeProjectId }) => runtimeProjectId,
      ),
    );
    return Array.from(this.projects.values()).flatMap((project) => {
      if (
        project.status !== "active" ||
        project.activeConfigurationRevisionId === null ||
        this.migratedProjects.has(project.id) ||
        runtimeProjects.has(project.id)
      ) {
        return [];
      }
      const revision = this.configurationRevisions.get(project.activeConfigurationRevisionId);
      return revision === undefined ? [] : [{ project, revision }];
    });
  }

  async migrateProjectTriggers(
    input: MigrateProjectTriggersInput,
  ): Promise<OrganizationTriggerRecord[]> {
    if (this.migratedProjects.has(input.projectId)) return [];
    const project = this.projects.get(input.projectId);
    if (
      project === undefined ||
      project.organizationId !== input.organizationId ||
      project.activeConfigurationRevisionId !== input.configurationRevisionId
    ) {
      throw new Error("project configuration changed during trigger migration");
    }
    const plans = this.planMigratedTriggers(input);
    const created: OrganizationTriggerRecord[] = [];
    for (const plan of plans) {
      created.push(await this.createMigratedTrigger(input, plan));
    }
    this.projectTriggerRoutes.delete(input.projectId);
    this.projects.set(input.projectId, {
      ...project,
      status: "archived",
      activeConfigurationRevisionId: null,
      archivedAt: this.now(),
      updatedAt: this.now(),
    });
    this.migratedProjects.add(input.projectId);
    return created;
  }

  private planMigratedTriggers(input: MigrateProjectTriggersInput): MemoryTriggerMigrationPlan[] {
    const compiled = input.triggers.map((candidate) => {
      if (candidate.format !== "single_run" && candidate.format !== "legacy_multistep") {
        throw new Error("invalid organization trigger format");
      }
      return {
        candidate,
        configuration: parseCompiledHubConfig(candidate.normalizedConfiguration),
      };
    });
    const legacyRoutes = this.projectTriggerRoutes.get(input.projectId) ?? [];
    const plans = compiled.map(({ candidate, configuration }) => {
      const configuredEventName = configuration.triggers[0]?.on;
      if (configuredEventName === undefined) {
        throw new Error(`migrated trigger ${candidate.name} has no configured event`);
      }
      const routes = legacyRoutes
        .filter((route) => route.triggerName === candidate.name)
        .map((route): OrganizationTriggerRoute => ({
          provider: route.provider,
          connectionId: route.connectionId,
          resourceId: route.resourceId,
          configuredEventName,
        }));
      return { candidate, configuration, routes };
    });
    if (plans.reduce((total, { routes }) => total + routes.length, 0) !== legacyRoutes.length) {
      throw new Error("project trigger routes do not match migrated triggers");
    }
    return plans;
  }

  private async createMigratedTrigger(
    input: MigrateProjectTriggersInput,
    plan: MemoryTriggerMigrationPlan,
  ): Promise<OrganizationTriggerRecord> {
    const { candidate, configuration, routes } = plan;
    const name = this.availableMigratedTriggerName(
      input.organizationId,
      input.projectSlug,
      candidate.name,
    );
    const now = this.now();
    const triggerId = randomUUID();
    const revisionId = randomUUID();
    const runtimeProjectId = this.createTriggerRuntimeProject({
      organizationId: input.organizationId,
      name: candidate.name,
      createdByUserId: null,
    });
    const trigger: OrganizationTriggerRecord = {
      id: triggerId,
      organizationId: input.organizationId,
      name,
      enabled: candidate.enabled,
      format: candidate.format,
      runtimeProjectId,
      activeRevisionId: revisionId,
      createdAt: now,
      updatedAt: now,
    };
    const revision: OrganizationTriggerRevisionRecord = {
      id: revisionId,
      triggerId,
      organizationId: input.organizationId,
      version: 1,
      yaml: candidate.yaml,
      normalizedConfiguration: candidate.normalizedConfiguration,
      contentHash: candidate.contentHash,
      sourceKind: "project_migration",
      sourceEvidence: candidate.sourceEvidence,
      createdByUserId: null,
      createdAt: now,
    };
    this.organizationTriggers.set(trigger.id, trigger);
    this.organizationTriggerRevisions.set(revision.id, revision);
    this.organizationTriggerRoutes.set(trigger.id, routes);
    const runtimeRevision = await this.insertProjectConfigurationRevision({
      projectId: runtimeProjectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "organization_trigger_adapter", triggerId },
      rawYaml: candidate.yaml,
      normalizedConfiguration: candidate.normalizedConfiguration,
      contentHash: candidate.contentHash,
    });
    await this.activateProjectConfigurationRevision(
      runtimeProjectId,
      runtimeRevision.id,
      runtimeTriggerRoutes(routes, configuration, candidate.name),
    );
    return trigger;
  }

  async listOrganizationTriggers(organizationId: string): Promise<OrganizationTriggerRecord[]> {
    return Array.from(this.organizationTriggers.values())
      .filter((trigger) => trigger.organizationId === organizationId)
      .sort(compareTriggerListKeys);
  }

  async listOrganizationTriggerPage(
    organizationId: string,
    request: TriggerListRequest,
  ): Promise<TriggerListPage> {
    const { enabled, nameContains, provider, position, limit } = request;
    const event = provider === undefined ? undefined : triggerProviderEvent(provider);
    const match = (source: string) =>
      event?.endsWith(".") === true ? source.startsWith(event) : source === event;
    const listed = await this.listOrganizationTriggers(organizationId);
    const records = listed
      .toSorted(compareTriggerListKeys)
      .filter(
        (trigger) =>
          (enabled === undefined || trigger.enabled === enabled) &&
          (nameContains === undefined ||
            trigger.name.toLowerCase().includes(nameContains.toLowerCase())) &&
          (event === undefined ||
            hasTriggerEvent(
              this.organizationTriggerRevisions.get(trigger.activeRevisionId)
                ?.normalizedConfiguration,
              match,
            )),
      );
    const bounded =
      position === undefined
        ? records
        : records.filter((trigger) => {
            const order = compareTriggerListKeys(trigger, position.key);
            return position.direction === "next" ? order > 0 : order < 0;
          });
    const page =
      position?.direction === "previous" ? bounded.slice(-limit) : bounded.slice(0, limit);
    const first = page[0];
    const last = page.at(-1);
    const index = first === undefined ? -1 : records.indexOf(first);
    return {
      records: page,
      next:
        last !== undefined && index + page.length < records.length
          ? { id: last.id, name: last.name, enabled: last.enabled }
          : null,
      previous:
        first !== undefined && index > 0
          ? { id: first.id, name: first.name, enabled: first.enabled }
          : null,
    };
  }

  async findOrganizationTrigger(
    organizationId: string,
    triggerId: string,
  ): Promise<OrganizationTriggerRecord | undefined> {
    const trigger = this.organizationTriggers.get(triggerId.toLowerCase());
    return trigger?.organizationId === organizationId ? trigger : undefined;
  }

  async hasOrganizationTriggerEvent(organizationId: string, event: string): Promise<boolean> {
    return (await this.listOrganizationTriggers(organizationId)).some((trigger) =>
      hasTriggerEvent(
        this.organizationTriggerRevisions.get(trigger.activeRevisionId)?.normalizedConfiguration,
        (source) => source === event,
      ),
    );
  }

  async findOrganizationTriggerRevision(
    triggerId: string,
    revisionId: string,
  ): Promise<OrganizationTriggerRevisionRecord | undefined> {
    const revision = this.organizationTriggerRevisions.get(revisionId);
    return revision?.triggerId === triggerId ? revision : undefined;
  }

  async listActiveOrganizationTriggerRevisions(
    organizationId: string,
  ): Promise<OrganizationTriggerRevisionRecord[]> {
    return Array.from(this.organizationTriggers.values()).flatMap((trigger) => {
      if (trigger.organizationId !== organizationId) return [];
      const revision = this.organizationTriggerRevisions.get(trigger.activeRevisionId);
      return revision?.triggerId === trigger.id && revision.organizationId === organizationId
        ? [revision]
        : [];
    });
  }

  async findOrganizationTriggerMigrationRevision(
    triggerId: string,
  ): Promise<OrganizationTriggerRevisionRecord | undefined> {
    return Array.from(this.organizationTriggerRevisions.values())
      .filter(
        (revision) =>
          revision.triggerId === triggerId && revision.sourceKind === "project_migration",
      )
      .sort((left, right) => left.version - right.version)[0];
  }

  deleteOrganizationTrigger(): Promise<never> {
    return Promise.reject(new Error("Trigger deletion needs a real database."));
  }

  listDeletedOrganizationTriggers(): Promise<never[]> {
    return Promise.resolve([]);
  }

  async saveOrganizationTrigger(
    input: SaveOrganizationTriggerInput,
  ): Promise<OrganizationTriggerRecord> {
    return this.withAdvisoryLock(linearTriggerRoutesLock(input.organizationId), () =>
      this.saveOrganizationTriggerWithCurrentRoutes(input),
    );
  }

  private async saveOrganizationTriggerWithCurrentRoutes(
    input: SaveOrganizationTriggerInput,
  ): Promise<OrganizationTriggerRecord> {
    const configuration = parseCompiledHubConfig(input.normalizedConfiguration);
    const linearConnectionIds = [...this.linearConnections.values()]
      .filter(({ organizationId }) => organizationId === input.organizationId)
      .map(({ id }) => id);
    const routes = input.enabled
      ? organizationTriggerRoutesForSave(configuration, input.routes, linearConnectionIds)
      : [];
    const existing = this.findSaveableTrigger(input);
    const now = this.now();
    const triggerId = existing?.id ?? randomUUID();
    const runtimeProjectId =
      existing?.runtimeProjectId ??
      this.createTriggerRuntimeProject({
        organizationId: input.organizationId,
        name: input.name,
        createdByUserId: input.createdByUserId,
      });
    const { trigger, revision } = this.buildSavedTriggerRecords(input, {
      existing,
      triggerId,
      runtimeProjectId,
      now,
    });
    this.organizationTriggerRevisions.set(revision.id, revision);
    this.organizationTriggers.set(trigger.id, trigger);
    this.organizationTriggerRoutes.set(trigger.id, routes);
    const runtimeRevision = await this.insertProjectConfigurationRevision({
      projectId: runtimeProjectId,
      sourceKind: input.sourceKind,
      sourceEvidence: { kind: "organization_trigger_adapter", triggerId },
      rawYaml: input.yaml,
      normalizedConfiguration: input.normalizedConfiguration,
      contentHash: input.contentHash,
      createdByUserId: input.createdByUserId,
    });
    await this.activateProjectConfigurationRevision(
      runtimeProjectId,
      runtimeRevision.id,
      runtimeTriggerRoutes(routes, configuration, input.name),
    );
    return trigger;
  }

  private buildSavedTriggerRecords(
    input: SaveOrganizationTriggerInput,
    base: {
      existing: OrganizationTriggerRecord | undefined;
      triggerId: string;
      runtimeProjectId: string;
      now: Date;
    },
  ): { trigger: OrganizationTriggerRecord; revision: OrganizationTriggerRevisionRecord } {
    const { existing, triggerId, runtimeProjectId, now } = base;
    const revisionId = randomUUID();
    const revision: OrganizationTriggerRevisionRecord = {
      id: revisionId,
      triggerId,
      organizationId: input.organizationId,
      version: this.nextTriggerRevisionVersion(triggerId),
      yaml: input.yaml,
      normalizedConfiguration: input.normalizedConfiguration,
      contentHash: input.contentHash,
      sourceKind: input.sourceKind,
      sourceEvidence: input.sourceEvidence,
      createdByUserId: input.createdByUserId,
      createdAt: now,
    };
    const trigger: OrganizationTriggerRecord = {
      id: triggerId,
      organizationId: input.organizationId,
      name: input.name,
      enabled: input.enabled,
      format: input.format,
      runtimeProjectId,
      activeRevisionId: revisionId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return { trigger, revision };
  }

  private findSaveableTrigger(
    input: SaveOrganizationTriggerInput,
  ): OrganizationTriggerRecord | undefined {
    const existing =
      input.triggerId === undefined ? undefined : this.organizationTriggers.get(input.triggerId);
    const missing = input.triggerId !== undefined && existing === undefined;
    if (missing || (existing !== undefined && existing.organizationId !== input.organizationId)) {
      throw new OrganizationTriggerNotFoundError();
    }
    if (
      Array.from(this.organizationTriggers.values()).some(
        (trigger) =>
          trigger.organizationId === input.organizationId &&
          trigger.name === input.name &&
          trigger.id !== input.triggerId,
      )
    ) {
      throw new TriggerNameConflictError();
    }
    return existing;
  }

  private nextTriggerRevisionVersion(triggerId: string): number {
    return (
      Math.max(
        0,
        ...Array.from(this.organizationTriggerRevisions.values())
          .filter((revision) => revision.triggerId === triggerId)
          .map((revision) => revision.version),
      ) + 1
    );
  }

  private createTriggerRuntimeProject(input: {
    organizationId: string;
    name: string;
    createdByUserId: string | null;
  }): string {
    const id = randomUUID();
    const now = this.now();
    this.projects.set(id, {
      id,
      organizationId: input.organizationId,
      name: `Trigger runtime: ${input.name}`,
      slug: `trigger-${id.slice(0, 8)}`,
      status: "active",
      createdByUserId: input.createdByUserId,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      activeConfigurationRevisionId: null,
    });
    this.configurationAuthorities.set(id, "manual");
    return id;
  }

  private availableMigratedTriggerName(
    organizationId: string,
    projectSlug: string,
    requestedName: string,
  ): string {
    const occupied = new Set(
      Array.from(this.organizationTriggers.values())
        .filter((trigger) => trigger.organizationId === organizationId)
        .map((trigger) => trigger.name),
    );
    if (!occupied.has(requestedName)) return requestedName;
    const base = `${projectSlug}-${requestedName}`;
    if (!occupied.has(base)) return base;
    let suffix = 2;
    while (occupied.has(`${base}-${String(suffix)}`)) suffix += 1;
    return `${base}-${String(suffix)}`;
  }

  async findProjectForOrganization(organizationId: string, projectId: string) {
    const project = this.projects.get(projectId);
    return project?.organizationId === organizationId ? project : undefined;
  }

  async findProjectById(projectId: string) {
    return this.projects.get(projectId);
  }

  async findProjectBySlugForOrganization(organizationId: string, slug: string) {
    return Array.from(this.projects.values()).find(
      (project) => project.organizationId === organizationId && project.slug === slug,
    );
  }

  async listOrganizationsOffPlanTemplate(planId: string, templateHash: string): Promise<string[]> {
    return [...this.organizationEntitlements.values()]
      .filter((row) => row.planId === planId && row.planVersion !== templateHash)
      .map((row) => row.organizationId);
  }

  async listOrganizationsForOperator(): Promise<OperatorOrganizationRecord[]> {
    return this.operatorOrganizations();
  }

  async findOrganizationForOperator(slug: string): Promise<OperatorOrganizationRecord | undefined> {
    return this.operatorOrganizations().find((organization) => organization.slug === slug);
  }

  async findOrganizationSlugById(organizationId: string): Promise<string | undefined> {
    return this.operatorOrganizations().find((organization) => organization.id === organizationId)
      ?.slug;
  }

  /** Distinct organizations derived from the membership fixtures — the in-memory store models
   * organizations only through those, so the operator picker reads the same source. */
  private operatorOrganizations(): OperatorOrganizationRecord[] {
    const seen = new Map<string, OperatorOrganizationRecord>();
    for (const membership of this.memberships) {
      seen.set(membership.organizationId, {
        id: membership.organizationId,
        name: membership.organizationName,
        slug: membership.organizationSlug,
      });
    }
    return Array.from(seen.values()).sort((left, right) => left.name.localeCompare(right.name));
  }

  async resolveTenantRouteAccess(
    userId: string,
    organizationSlug: string,
    projectSlug?: string,
  ): Promise<TenantRouteAccess | undefined> {
    const membership = this.memberships.find(
      (candidate) => candidate.userId === userId && candidate.organizationSlug === organizationSlug,
    );
    if (membership === undefined) return undefined;
    const project =
      projectSlug === undefined
        ? undefined
        : Array.from(this.projects.values()).find(
            (candidate) =>
              candidate.organizationId === membership.organizationId &&
              candidate.slug === projectSlug &&
              candidate.status === "active",
          );
    if (projectSlug !== undefined && project === undefined) return undefined;
    return {
      organization: {
        id: membership.organizationId,
        name: membership.organizationName,
        slug: membership.organizationSlug,
      },
      membership: { id: membership.membershipId, role: membership.role },
      ...(project === undefined ? {} : { project }),
    };
  }

  async archiveProject(organizationId: string, projectId: string, _userId: string) {
    const project = await this.findProjectForOrganization(organizationId, projectId);
    if (project === undefined) throw new Error("project access denied");
    const now = new Date();
    const archived: ProjectRecord = {
      ...project,
      status: "archived",
      archivedAt: now,
      updatedAt: now,
      activeConfigurationRevisionId: null,
    };
    this.projects.set(projectId, archived);
    return archived;
  }

  async updateProjectSlug(
    organizationId: string,
    projectId: string,
    slug: string,
    _userId: string,
  ) {
    const project = await this.findProjectForOrganization(organizationId, projectId);
    if (project === undefined) throw new Error("project access denied");
    const updated = { ...project, slug, updatedAt: new Date() };
    this.projects.set(projectId, updated);
    return updated;
  }

  async insertProjectConfigurationRevision(
    input: InsertProjectConfigurationRevisionInput,
  ): Promise<ProjectConfigurationRevisionRecord> {
    const project = this.projects.get(input.projectId);
    if (project?.status !== "active") throw new Error("project not found");
    const version =
      Math.max(
        0,
        ...Array.from(this.configurationRevisions.values())
          .filter((revision) => revision.projectId === input.projectId)
          .map((revision) => revision.version),
      ) + 1;
    const now = new Date();
    const revision: ProjectConfigurationRevisionRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      organizationId: project.organizationId,
      version,
      sourceKind: input.sourceKind,
      sourceEvidence: input.sourceEvidence,
      rawYaml: input.rawYaml ?? null,
      normalizedConfiguration: input.normalizedConfiguration,
      validationErrors: input.validationErrors ?? null,
      contentHash: input.contentHash,
      createdByUserId: input.createdByUserId ?? null,
      receivedAt: now,
      createdAt: now,
      validatedAt: input.validationErrors === undefined ? now : null,
    };
    this.configurationRevisions.set(revision.id, revision);
    return revision;
  }

  async activateProjectConfigurationRevision(
    projectId: string,
    revisionId: string,
    routes?: readonly ProjectTriggerRoute[],
  ) {
    const project = this.projects.get(projectId);
    const revision = this.configurationRevisions.get(revisionId);
    if (project?.status !== "active" || revision?.projectId !== projectId)
      throw new Error("configuration revision not found");
    if (revision.validationErrors !== null) throw new Error("invalid configuration revision");
    this.projectTriggerRoutes.set(projectId, [
      ...(routes ?? this.projectTriggerRoutes.get(projectId) ?? []),
    ]);
    this.projects.set(projectId, {
      ...project,
      activeConfigurationRevisionId: revisionId,
      updatedAt: new Date(),
    });
    return revision;
  }

  async findProjectConfigurationRollbackTarget(projectId: string) {
    const active = await this.findActiveProjectConfiguration(projectId);
    return Array.from(this.configurationRevisions.values())
      .filter(
        (revision) =>
          revision.projectId === projectId &&
          revision.validationErrors === null &&
          active !== undefined &&
          revision.version < active.version,
      )
      .sort((left, right) => right.version - left.version)[0];
  }

  async rollbackProjectConfiguration(
    projectId: string,
    targetRevisionId: string,
    routes: readonly ProjectTriggerRoute[],
  ) {
    const target = await this.findProjectConfigurationRollbackTarget(projectId);
    if (target?.id !== targetRevisionId) throw new Error("configuration rollback target changed");
    return this.activateProjectConfigurationRevision(projectId, targetRevisionId, routes);
  }

  async findActiveProjectConfiguration(projectId: string) {
    const revisionId = this.projects.get(projectId)?.activeConfigurationRevisionId;
    return revisionId === null || revisionId === undefined
      ? undefined
      : this.configurationRevisions.get(revisionId);
  }

  async findProjectConfigurationRevision(projectId: string, revisionId: string) {
    const revision = this.configurationRevisions.get(revisionId);
    return revision?.projectId === projectId ? revision : undefined;
  }

  async switchProjectConfigurationToManual(input: SwitchProjectConfigurationToManualInput) {
    const revision = await this.insertProjectConfigurationRevision({
      projectId: input.projectId,
      sourceKind: "manual",
      sourceEvidence: {
        kind: "authority-switch",
        formattingPreserved: true,
        bundle: input.bundle,
      },
      rawYaml: input.rawYaml,
      normalizedConfiguration: input.normalizedConfiguration,
      contentHash: input.contentHash,
      createdByUserId: input.userId,
    });
    this.configurationAuthorities.set(input.projectId, "manual");
    this.githubConfigurationSources.delete(input.projectId);
    return this.activateProjectConfigurationRevision(input.projectId, revision.id, input.routes);
  }

  async setProjectGitHubConfigurationSource(
    input: SetProjectGitHubConfigurationSourceInput,
  ): Promise<void> {
    const project = this.projects.get(input.projectId);
    if (project?.status !== "active") throw new Error("project access denied");
    this.configurationAuthorities.set(input.projectId, "github");
    this.githubConfigurationSources.set(input.projectId, {
      githubConnectionId: input.githubConnectionId,
      githubRepositoryId: input.githubRepositoryId,
      githubRepositoryFullName: input.githubRepositoryFullName,
      githubDefaultBranch: input.githubDefaultBranch,
      automaticDeploymentEnabled: input.automaticDeploymentEnabled,
    });
  }

  async recordConfigurationSyncAttempt(
    input: RecordConfigurationSyncAttemptInput,
  ): Promise<ConfigurationSyncAttemptRecord> {
    const attempt: ConfigurationSyncAttemptRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      githubConnectionId: input.githubConnectionId,
      githubRepositoryId: input.githubRepositoryId,
      webhookDeliveryId: input.webhookDeliveryId,
      commitSha: input.commitSha,
      outcome: input.outcome,
      evidence: structuredClone(input.evidence),
      createdAt: this.options.now?.() ?? new Date(),
    };
    const attempts = this.configurationSyncAttempts.get(input.projectId) ?? [];
    attempts.push(attempt);
    this.configurationSyncAttempts.set(input.projectId, attempts);
    return attempt;
  }

  async projectConfigurationReadModel(projectId: string) {
    const authority = this.configurationAuthorities.get(projectId);
    if (authority === undefined) throw new Error("configuration authority not found");
    return {
      authority,
      activeRevision: (await this.findActiveProjectConfiguration(projectId)) ?? null,
      lastSyncAttempt: this.configurationSyncAttempts.get(projectId)?.at(-1) ?? null,
      sourceState:
        authority === "manual"
          ? ({ kind: "manual", formattingPreserved: false } as const)
          : this.githubConfigurationSourceState(projectId),
    };
  }

  private githubConfigurationSourceState(projectId: string) {
    const source: Partial<SetProjectGitHubConfigurationSourceInput> =
      this.githubConfigurationSources.get(projectId) ?? {};
    return {
      kind: "github",
      githubConnectionId: source.githubConnectionId ?? "unavailable",
      githubRepositoryId: source.githubRepositoryId ?? 0,
      githubRepositoryFullName: source.githubRepositoryFullName ?? "unavailable",
      githubDefaultBranch: source.githubDefaultBranch ?? "main",
      automaticDeploymentEnabled: source.automaticDeploymentEnabled ?? false,
    } as const;
  }

  async getHomeChecklistCompletedAt(organizationId: string): Promise<Date | null> {
    return this.homeChecklistCompletions.get(organizationId) ?? null;
  }

  async completeHomeChecklist(organizationId: string): Promise<Date> {
    if (!this.organizationIds.has(organizationId)) throw new Error("organization is unavailable");
    const completedAt = this.homeChecklistCompletions.get(organizationId) ?? this.now();
    this.homeChecklistCompletions.set(organizationId, completedAt);
    return completedAt;
  }

  async organizationConnectionUsage(organizationId: string): Promise<OrganizationConnectionUsage> {
    const inOrganization = <T extends { organizationId: string; id: string }>(
      connections: Iterable<T>,
      name: (connection: T) => string,
    ) =>
      Array.from(connections)
        .filter((connection) => connection.organizationId === organizationId)
        .sort((a, b) => name(a).localeCompare(name(b)) || a.id.localeCompare(b.id));
    return {
      github: inOrganization(this.githubConnections.values(), (c) => c.accountLogin),
      discord: inOrganization(this.discordConnections.values(), (c) => c.guildName),
      slack: inOrganization(this.slackConnections.values(), (c) => c.teamName),
      linear: inOrganization(this.linearConnections.values(), (c) => c.linearOrganizationName),
    };
  }

  async listGitHubRepositories(organizationId: string) {
    return Array.from(this.githubRepositories.values()).filter(
      (repository) => repository.organizationId === organizationId,
    );
  }

  async findGitHubRepositoryForOrganization(organizationId: string, fullName: string) {
    const rows = Array.from(this.githubRepositories.values()).filter(
      (repository) =>
        repository.organizationId === organizationId && repository.fullName === fullName,
    );
    if (rows.length > 1) throw new Error("github repository resource is ambiguous");
    return rows[0];
  }

  private upsertGitHubRepositories(
    organizationId: string,
    connectionId: string,
    repositories: Array<
      Pick<GitHubRepositoryRecord, "repositoryId" | "fullName" | "defaultBranch">
    >,
  ) {
    for (const repository of repositories) {
      const id =
        this.githubRepositories.get(`${connectionId}:${repository.repositoryId}`)?.id ??
        randomUUID();
      this.githubRepositories.set(`${connectionId}:${repository.repositoryId}`, {
        id,
        organizationId,
        connectionId,
        ...repository,
      });
    }
  }

  async findGitHubConfigurationTarget(
    projectId: string,
    repositoryId?: number,
  ): Promise<GitHubConfigurationTarget | undefined> {
    const source = this.githubConfigurationSources.get(projectId);
    if (
      source === undefined ||
      (repositoryId !== undefined && source.githubRepositoryId !== repositoryId)
    ) {
      return undefined;
    }
    const repository = Array.from(this.githubRepositories.values()).find(
      (candidate) =>
        candidate.connectionId === source.githubConnectionId &&
        candidate.repositoryId === source.githubRepositoryId,
    );
    const connection = Array.from(this.githubConnections.values()).find(
      (candidate) => candidate.id === source.githubConnectionId,
    );
    return repository === undefined || connection === undefined
      ? undefined
      : {
          ...repository,
          projectId,
          installationId: connection.installationId,
          automaticDeploymentEnabled: source.automaticDeploymentEnabled,
        };
  }

  async listGitHubConfigurationTargets(
    organizationId: string,
    connectionId: string,
    repositoryId: number,
  ): Promise<GitHubConfigurationTarget[]> {
    return Array.from(this.githubConfigurationSources.entries()).flatMap(([projectId, source]) => {
      const project = this.projects.get(projectId);
      if (
        project?.organizationId !== organizationId ||
        project.status !== "active" ||
        source.githubConnectionId !== connectionId ||
        source.githubRepositoryId !== repositoryId
      ) {
        return [];
      }
      const repository = Array.from(this.githubRepositories.values()).find(
        (candidate) =>
          candidate.connectionId === source.githubConnectionId &&
          candidate.repositoryId === source.githubRepositoryId,
      );
      const connection = Array.from(this.githubConnections.values()).find(
        (candidate) => candidate.id === source.githubConnectionId,
      );
      return repository === undefined || connection === undefined
        ? []
        : [
            {
              ...repository,
              projectId,
              installationId: connection.installationId,
              automaticDeploymentEnabled: source.automaticDeploymentEnabled,
            },
          ];
    });
  }

  private addOrganizationRun(run: TriggerRunRecord) {
    this.triggerRuns.set(run.id, run);
    const order = this.organizationRunOrder.get(run.organizationId) ?? [];
    const createdAt = run.createdAt.getTime();
    let low = 0;
    let high = order.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const entry = order[middle]!;
      if (
        entry.createdAt < createdAt ||
        (entry.createdAt === createdAt && entry.id.localeCompare(run.id) < 0)
      ) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    order.splice(low, 0, { id: run.id, createdAt });
    this.organizationRunOrder.set(run.organizationId, order);
  }

  private *organizationRunsSince(organizationId: string, since: Date) {
    const order = this.organizationRunOrder.get(organizationId);
    if (order === undefined) return;
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const entry = order[index]!;
      if (entry.createdAt < since.getTime()) break;
      const run = this.triggerRuns.get(entry.id);
      if (run !== undefined) yield run;
    }
  }

  async summarizeTriggerRuns(organizationId: string, since: Date): Promise<TriggerRunSummary[]> {
    const byProject = new Map<string, TriggerRunSummary[]>();
    const summaries: TriggerRunSummary[] = [];
    for (const trigger of this.organizationTriggers.values()) {
      if (trigger.organizationId !== organizationId) continue;
      const summary: TriggerRunSummary = {
        triggerId: trigger.id,
        total: 0,
        failed: 0,
        latest: null,
      };
      summaries.push(summary);
      byProject.set(trigger.runtimeProjectId, [
        ...(byProject.get(trigger.runtimeProjectId) ?? []),
        summary,
      ]);
    }
    const order = this.organizationRunOrder.get(organizationId) ?? [];
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const run = this.triggerRuns.get(order[index]!.id);
      if (run === undefined) continue;
      for (const summary of byProject.get(run.projectId) ?? [])
        tallyTriggerRun(summary, run, since);
    }
    return summaries;
  }

  listRunsPerDay: Database["listRunsPerDay"] = async (organizationId, since, until) => {
    const days = new Map<string, RunsDay>();
    for (const { id } of this.organizationRunOrder.get(organizationId) ?? []) {
      const run = this.triggerRuns.get(id);
      if (run === undefined || run.createdAt < since || run.createdAt >= until) continue;
      const day = chartDayKey(run.createdAt);
      const entry = days.get(day) ?? { day, total: 0, failed: 0 };
      entry.total += 1;
      if (DID_NOT_FINISH_STATUSES.has(run.status)) entry.failed += 1;
      days.set(day, entry);
    }
    return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
  };

  listTriggerMatchActivity: Database["listTriggerMatchActivity"] = async (
    organizationId,
    window,
  ) => {
    const matches = countMatchesByProject(this.matchEvidence(organizationId), window);
    const receipts = this.recentReceiptTotals(organizationId, window);
    return Array.from(this.organizationTriggers.values())
      .filter((trigger) => trigger.organizationId === organizationId && trigger.enabled)
      .flatMap(({ id, name, runtimeProjectId, activeRevisionId }) => {
        const configuration =
          this.organizationTriggerRevisions.get(activeRevisionId)?.normalizedConfiguration;
        const counts = matches.get(runtimeProjectId) ?? { previousMatches: 0, recentMatches: 0 };
        return triggerMatchActivity({ id, name, configuration }, counts, receipts);
      });
  };

  private *matchEvidence(organizationId: string): Generator<MatchEvidence> {
    const runProjects = new Map<string, string[]>();
    for (const { id } of this.organizationRunOrder.get(organizationId) ?? []) {
      const run = this.triggerRuns.get(id);
      if (run === undefined) continue;
      runProjects.set(run.providerEventReceiptId, [
        ...(runProjects.get(run.providerEventReceiptId) ?? []),
        run.projectId,
      ]);
    }
    for (const receipt of this.providerEventReceipts.values()) {
      if (receipt.organizationId !== organizationId) continue;
      yield {
        provider: receipt.provider,
        receivedAt: receipt.receivedAt,
        droppedReason: receipt.droppedReason,
        runProjects: runProjects.get(receipt.id) ?? [],
        routedProjects: (receipt.acceptedRoutes ?? []).map(({ projectId }) => projectId),
      };
    }
  }

  private recentReceiptTotals(organizationId: string, window: TriggerMatchWindow) {
    const totals = new Map<string, number>();
    for (const {
      organizationId: owner,
      provider,
      receivedAt,
    } of this.providerEventReceipts.values()) {
      if (owner !== organizationId || receivedAt < window.recentStart || receivedAt > window.now)
        continue;
      totals.set(provider, (totals.get(provider) ?? 0) + 1);
    }
    return totals;
  }

  async listOrganizationRunsSince(
    organizationId: string,
    since: Date,
    limit: number,
  ): Promise<OrganizationRunRecord[]> {
    const recent: TriggerRunRecord[] = [];
    for (const run of this.organizationRunsSince(organizationId, since)) {
      if (recent.length >= limit) break;
      recent.push(run);
    }
    if (recent.length === 0) return [];

    const firstAgentSteps = new Map<string, WorkflowStepRunRecord | undefined>(
      recent.map(({ id }) => [id, undefined]),
    );
    for (const step of this.workflowStepRuns.values()) {
      if (step.agentExecutionId === null || !firstAgentSteps.has(step.triggerRunId)) continue;
      const first = firstAgentSteps.get(step.triggerRunId);
      if (first === undefined || step.ordinal < first.ordinal) {
        firstAgentSteps.set(step.triggerRunId, step);
      }
    }

    return recent.flatMap((run) => {
      const receipt = this.providerEventReceipts.get(run.providerEventReceiptId);
      if (receipt === undefined) return [];
      const step = firstAgentSteps.get(run.id);
      const execution =
        step?.agentExecutionId == null
          ? undefined
          : this.agentExecutions.get(step.agentExecutionId);
      const trigger = Array.from(this.organizationTriggers.values()).find(
        ({ runtimeProjectId }) => runtimeProjectId === run.projectId,
      );
      return [
        {
          id: run.id,
          triggerName: trigger?.name ?? run.configuredTriggerName,
          provider: receipt.provider,
          source: receipt.source,
          status: run.status,
          receivedAt: receipt.receivedAt,
          agent: organizationRunAgent(run, step, execution),
          payloadExpiredAt: run.payloadExpiredAt?.toISOString() ?? null,
        },
      ];
    });
  }

  private droppedReceipts(organizationId: string) {
    return [...this.providerEventReceipts.values()]
      .flatMap((receipt) =>
        receipt.organizationId === organizationId &&
        receipt.droppedReason !== null &&
        !this.triggerRunIdsByProviderEventReceipt.has(receipt.id)
          ? [{ ...receipt, droppedReason: receipt.droppedReason }]
          : [],
      )
      .sort((a, b) => compareRunsNewestFirst(receiptOrder(a), receiptOrder(b)));
  }

  async listDroppedEventPage(organizationId: string, request: DroppedEventPageRequest) {
    const { limit, provider, source, reason, receivedSince, position } = request;
    const records = this.droppedReceipts(organizationId).filter((receipt) => {
      const displayed = displayedDropReason(receipt.droppedReason);
      return (
        (provider === undefined || provider === droppedEventProvider(receipt)) &&
        (source === undefined || source === receipt.source) &&
        (receivedSince === undefined || receipt.receivedAt >= receivedSince) &&
        (reason === undefined ||
          reason === displayed ||
          (reason === "routing" && ROUTING_DROP_REASONS.some((code) => code === displayed)))
      );
    });
    const micros =
      position === undefined ? undefined : activityTimestampMicros(position.key.createdAt);
    const inRange = records.filter((receipt) => {
      if (position === undefined || micros === undefined) return true;
      const order = compareRunsNewestFirst(receiptOrder(receipt), { micros, id: position.key.id });
      return position.direction === "before" ? order > 0 : order < 0;
    });
    const page = position?.direction === "after" ? inRange.slice(-limit) : inRange.slice(0, limit);
    const first = page[0];
    const last = page.at(-1);
    const key = (receipt: ProviderEventReceiptRecord) => ({
      createdAt: receipt.receivedAt.toISOString(),
      id: receipt.id,
    });
    return {
      records: page.map((receipt) => ({
        id: receipt.id,
        provider: droppedEventProvider(receipt),
        source: receipt.source,
        receivedAt: receipt.receivedAt.toISOString(),
        workspaceOrRepo: receipt.repo ?? this.droppedReceiptWorkspace(receipt),
        reason: displayedDropReason(receipt.droppedReason),
        triggerId: this.droppedReceiptTrigger(receipt),
      })),
      newer: first !== undefined && records[0] !== first ? key(first) : null,
      older: last !== undefined && records.at(-1) !== last ? key(last) : null,
    };
  }

  private droppedReceiptTrigger(receipt: ProviderEventReceiptRecord): string | null {
    if (receipt.droppedReason !== "trigger_filters_rejected" || receipt.provider !== "manual")
      return null;
    const bound = receipt.manualReplayBinding?.triggerId;
    if (bound != null) return bound;
    const [route, other] = receipt.acceptedRoutes ?? [];
    if (route === undefined || other !== undefined) return null;
    return this.singleRunTriggerForDroppedRoute(receipt, route);
  }

  private singleRunTriggerForDroppedRoute(
    receipt: ProviderEventReceiptRecord,
    route: { projectId: string },
  ) {
    const triggers = [...this.organizationTriggers.values()].filter(
      (trigger) =>
        trigger.organizationId === receipt.organizationId &&
        trigger.format === "single_run" &&
        trigger.runtimeProjectId === route.projectId,
    );
    return triggers.length === 1 ? (triggers[0]?.id ?? null) : null;
  }

  private droppedReceiptWorkspace(receipt: ProviderEventReceiptRecord): string | null {
    const stores = {
      linear: this.linearConnections,
      slack: this.slackConnections,
      discord: this.discordConnections,
    };
    const { provider } = receipt;
    if (provider !== "linear" && provider !== "slack" && provider !== "discord") return null;
    const connections: Iterable<{ id: string; organizationId: string; slug: string }> =
      stores[provider].values();
    return (
      Array.from(connections).find(
        ({ id, organizationId }) =>
          id === receipt.connectionId && organizationId === receipt.organizationId,
      )?.slug ?? null
    );
  }

  async readDroppedEventPresence(
    organizationId: string,
    provider: ConnectionProvider,
    since: Date,
  ): Promise<DroppedEventPresence> {
    const candidates = [...this.providerEventReceipts.values()]
      .filter(
        (receipt) =>
          receipt.organizationId === organizationId &&
          receipt.provider === provider &&
          receipt.receivedAt >= since &&
          receipt.droppedReason !== null,
      )
      .sort((a, b) => compareRunsNewestFirst(receiptOrder(a), receiptOrder(b)))
      .slice(0, DROPPED_EVENT_CANDIDATE_LIMIT);
    if (candidates.some(({ id }) => !this.triggerRunIdsByProviderEventReceipt.has(id))) {
      return "some";
    }
    return candidates.length === DROPPED_EVENT_CANDIDATE_LIMIT ? "unknown" : "none";
  }

  async countRecentDroppedEvents(organizationId: string, since: Date) {
    return groupDropCounts(
      this.droppedReceipts(organizationId)
        .filter(
          ({ receivedAt, droppedReason }) =>
            receivedAt >= since && droppedReason !== GITHUB_LIFECYCLE_RECEIPT,
        )
        .slice(0, RECENT_DROP_COUNT_LIMIT)
        .map(({ provider, droppedReason }) => ({ provider, reason: droppedReason, count: 1 })),
    );
  }

  async isOrganizationMember(): Promise<boolean> {
    return false;
  }

  startConnectionAttempt(_input: StartConnectionAttemptInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  findConnectionAttemptConfiguration() {
    return Promise.resolve(undefined);
  }

  readConnectionAttempt(_input: ReadConnectionAttemptInput) {
    return connectionPersistenceUnavailable();
  }

  consumeConnectionAttempt(_input: ReadConnectionAttemptInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  advanceGitHubConnectionAttempt(_input: AdvanceGitHubConnectionAttemptInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  bindGitHubConnection(_input: BindGitHubConnectionInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  bindDiscordConnection(_input: BindDiscordConnectionInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  bindSlackConnection(_input: BindSlackConnectionInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  completeSlackProviderApplication(_input: CompleteSlackProviderApplicationInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  // Memory fixtures supply verified bindings. OAuth attempt persistence belongs to PostgreSQL.
  async setLinearConnection(connection: LinearConnectionRecord): Promise<void> {
    await this.withLinearConnectionChange(connection.organizationId, async () => {
      const existing = this.linearConnections.get(connection.linearOrganizationId);
      if (
        existing !== undefined &&
        (existing.id !== connection.id || existing.organizationId !== connection.organizationId)
      ) {
        throw new Error("Linear workspace already bound");
      }
      const additions = [...this.organizationTriggers.values()].flatMap((trigger) => {
        if (!trigger.enabled || trigger.organizationId !== connection.organizationId) return [];
        const project = this.projects.get(trigger.runtimeProjectId);
        const revision = this.organizationTriggerRevisions.get(trigger.activeRevisionId);
        if (
          project?.status !== "active" ||
          project.activeConfigurationRevisionId === null ||
          revision === undefined
        )
          return [];
        const configuration = parseCompiledHubConfig(revision.normalizedConfiguration);
        const routes = linearRoutesForConnection(configuration, connection.id);
        return routes.length === 0 ? [] : [{ trigger, routes }];
      });
      this.linearConnections.set(connection.linearOrganizationId, connection);
      for (const { trigger, routes } of additions) {
        const organizationRoutes = this.organizationTriggerRoutes.get(trigger.id) ?? [];
        const projectRoutes = this.projectTriggerRoutes.get(trigger.runtimeProjectId) ?? [];
        for (const route of routes) {
          const sameBinding = (candidate: OrganizationTriggerRoute | ProjectTriggerRoute) =>
            candidate.provider === "linear" &&
            candidate.connectionId === route.connectionId &&
            candidate.resourceId === route.resourceId;
          if (
            !organizationRoutes.some(
              (row) => sameBinding(row) && row.configuredEventName === route.configuredEventName,
            )
          )
            organizationRoutes.push(route);
          if (
            !projectRoutes.some((row) => sameBinding(row) && row.triggerName === route.triggerName)
          )
            projectRoutes.push(route);
        }
        this.organizationTriggerRoutes.set(trigger.id, organizationRoutes);
        this.projectTriggerRoutes.set(trigger.runtimeProjectId, projectRoutes);
      }
    });
  }

  removeMemoryMember(organizationId: string, userId: string): Promise<void> {
    return this.withAdvisoryLock(interactiveSessionLock, async () => {
      const index = this.memberships.findIndex(
        (row) => row.organizationId === organizationId && row.userId === userId,
      );
      if (index < 0) return;
      this.memberships.splice(index, 1);
      this.surfaces.dropMember(organizationId, userId);
    });
  }

  async removeLinearConnection(organizationId: string, connectionId: string): Promise<void> {
    await this.withLinearConnectionChange(organizationId, async () => {
      const connection = [...this.linearConnections.values()].find(
        (row) => row.id === connectionId && row.organizationId === organizationId,
      );
      if (connection === undefined) return;
      const keep = (route: OrganizationTriggerRoute | ProjectTriggerRoute) =>
        route.provider !== "linear" || route.connectionId !== connectionId;
      for (const [id, routes] of this.organizationTriggerRoutes) {
        if (this.organizationTriggers.get(id)?.organizationId === organizationId) {
          this.organizationTriggerRoutes.set(id, routes.filter(keep));
        }
      }
      for (const [id, routes] of this.projectTriggerRoutes) {
        if (this.projects.get(id)?.organizationId === organizationId) {
          this.projectTriggerRoutes.set(id, routes.filter(keep));
        }
      }
      this.linearConnections.delete(connection.linearOrganizationId);
      this.surfaces.dropConnection(connection);
    });
  }

  private withLinearConnectionChange(organizationId: string, change: () => Promise<void>) {
    return this.withAdvisoryLock(linearTriggerRoutesLock(organizationId), () =>
      this.withAdvisoryLock(interactiveSessionLock, change),
    );
  }

  bindLinearConnection(_input: BindLinearConnectionInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  completeLinearProviderApplication(_input: CompleteLinearProviderApplicationInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  updateLinearConnectionTokens(_input: UpdateLinearConnectionTokensInput): Promise<void> {
    return connectionPersistenceUnavailable();
  }

  withLinearConnectionRefresh<T>(
    linearOrganizationId: string,
    operation: LinearConnectionRefreshOperation<T>,
  ): Promise<T> {
    return this.withAdvisoryLock(
      JSON.stringify(["paseo-connection", "linear", "external", linearOrganizationId]),
      async () => {
        const connection = this.linearConnections.get(linearOrganizationId);
        return operation(connection, async (input) => {
          const current = this.linearConnections.get(linearOrganizationId);
          if (current === undefined) throw new Error("Linear connection unavailable");
          this.linearConnections.set(linearOrganizationId, { ...current, ...input });
        });
      },
    );
  }

  disconnectConnection(
    _provider: ConnectionProvider,
    _connectionId: string,
    _access: ConnectionStartAuthority,
  ) {
    return connectionPersistenceUnavailable();
  }

  findGitHubConnection(_installationId: number): Promise<GitHubConnectionRecord | undefined> {
    return Promise.resolve(this.githubConnections.get(_installationId));
  }

  findDiscordConnection(_guildId: string): Promise<DiscordConnectionRecord | undefined> {
    return Promise.resolve(this.discordConnections.get(_guildId));
  }

  findSlackConnection(_teamId: string): Promise<SlackConnectionRecord | undefined> {
    return Promise.resolve(this.slackConnections.get(_teamId));
  }

  findLinearConnection(_linearOrganizationId: string): Promise<LinearConnectionRecord | undefined> {
    return Promise.resolve(this.linearConnections.get(_linearOrganizationId));
  }

  findSlackConnectionByIdForOrganization(
    organizationId: string,
    connectionId: string,
  ): Promise<SlackConnectionRecord | undefined> {
    for (const connection of this.slackConnections.values()) {
      if (connection.organizationId === organizationId && connection.id === connectionId) {
        return Promise.resolve(connection);
      }
    }
    return Promise.resolve(undefined);
  }

  findSlackConnectionForOrganization(
    organizationId: string,
    teamId: string,
  ): Promise<SlackConnectionRecord | undefined> {
    const connection = this.slackConnections.get(teamId);
    return Promise.resolve(connection?.organizationId === organizationId ? connection : undefined);
  }

  findLinearConnectionForOrganization(
    organizationId: string,
    linearOrganizationId: string,
  ): Promise<LinearConnectionRecord | undefined> {
    const connection = this.linearConnections.get(linearOrganizationId);
    return Promise.resolve(connection?.organizationId === organizationId ? connection : undefined);
  }

  findDiscordConnectionForOrganization(
    organizationId: string,
    guildId: string,
  ): Promise<DiscordConnectionRecord | undefined> {
    const connection = this.discordConnections.get(guildId);
    return Promise.resolve(connection?.organizationId === organizationId ? connection : undefined);
  }

  removeDiscordConnection(): Promise<void> {
    return Promise.resolve();
  }

  async close(): Promise<void> {}

  private readAttachment(id: string): AttachmentRecord {
    const attachment = this.attachments.get(id);
    if (attachment === undefined) throw new Error(`attachment not found: ${id}`);
    return attachment;
  }

  private async acceptMemoryEvent({
    input,
    organizationId,
    connectionId,
    resourceId,
    reason,
  }: MemoryEventBinding): Promise<ProviderEventAcceptance> {
    const receiptId = this.findReceiptId(organizationId, input.deliveryId, input.signatureHash);
    if (receiptId !== undefined) return this.replayMemoryEvent(receiptId);
    if (organizationId === undefined || connectionId === undefined) {
      return {
        status: "dropped",
        receiptId: input.deliveryId,
        reason: reason ?? "provider_unbound",
      };
    }
    return this.acceptBoundMemoryEvent({ input, organizationId, connectionId, resourceId, reason });
  }

  private replayMemoryEvent(receiptId: string): ProviderEventAcceptance {
    const receipt = this.providerEventReceipts.get(receiptId);
    if (receipt === undefined) throw new Error("provider receipt unavailable");
    const marked = markedProviderReplay(receipt);
    if (marked !== undefined) return marked;
    if (receipt.droppedReason !== null) {
      return { status: "dropped", receiptId, reason: receipt.droppedReason };
    }
    if (receipt.acceptedRoutes === null) return { status: "duplicate", receiptId };
    return {
      status: "accepted",
      receiptId,
      events: receipt.acceptedRoutes.map((route) => ({
        providerEventReceiptId: receipt.id,
        organizationId: receipt.organizationId,
        projectId: route.projectId,
        configurationRevisionId: route.configurationRevisionId,
        deliveryId: receipt.deliveryId,
        source: receipt.source,
        payload: receipt.payload,
        receivedAt: receipt.receivedAt,
        connectionId: route.connectionId,
        resourceId: route.resourceId,
      })),
    };
  }

  private acceptBoundMemoryEvent({
    input,
    organizationId,
    connectionId,
    resourceId,
    reason,
  }: BoundMemoryEvent): ProviderEventAcceptance {
    const provider = providerForInput(input);
    if (provider === "linear" && reason === "unsupported_event") {
      return this.acceptUnsupportedLinearReceipt(input, organizationId, connectionId);
    }
    const receipt = this.insertProviderEventReceipt({
      organizationId,
      provider,
      connectionId,
      resourceId,
      input,
    });
    if (reason !== undefined) {
      this.providerEventReceipts.set(receipt.id, {
        ...receipt,
        droppedReason: reason,
        preRoutingDrop: preRoutingDropEvidence(reason),
      });
      return {
        status: "dropped",
        receiptId: receipt.id,
        reason,
      };
    }
    return this.routeMemoryEvent(receipt, {
      input,
      organizationId,
      connectionId,
      resourceId,
      provider,
    });
  }

  private routeMemoryEvent(
    receipt: ProviderEventReceiptRecord,
    { input, organizationId, connectionId, resourceId, provider }: MemoryEventRouting,
  ): ProviderEventAcceptance {
    const routes = this.memoryEventRoutes({ organizationId, connectionId, resourceId, provider });
    if (routes.length === 0) {
      this.providerEventReceipts.set(receipt.id, {
        ...receipt,
        droppedReason: "no_project_route",
        preRoutingDrop: "no_project_route",
      });
      return { status: "dropped", receiptId: receipt.id, reason: "no_project_route" };
    }
    const projectRoutes = new Map<string, (typeof routes)[number]>();
    for (const route of routes) {
      if (!projectRoutes.has(route.projectId)) projectRoutes.set(route.projectId, route);
    }

    const events: DurableProviderEvent[] = [...projectRoutes.values()].map((route) => ({
      providerEventReceiptId: receipt.id,
      organizationId,
      projectId: route.projectId,
      configurationRevisionId: this.projects.get(route.projectId)!.activeConfigurationRevisionId!,
      deliveryId: input.deliveryId,
      source: input.source,
      payload: input.payload,
      receivedAt: input.receivedAt,
      connectionId,
      resourceId: route.resourceId,
    }));
    const acceptedRoutes = events.map((event) => ({
      projectId: event.projectId,
      configurationRevisionId: event.configurationRevisionId,
      connectionId: event.connectionId,
      resourceId: event.resourceId,
    }));
    this.providerEventReceipts.set(receipt.id, { ...receipt, acceptedRoutes });
    return { status: "accepted", events, receiptId: receipt.id };
  }

  private memoryEventRoutes({
    organizationId,
    connectionId,
    resourceId,
    provider,
  }: Omit<MemoryEventRouting, "input">) {
    return Array.from(this.projectTriggerRoutes.entries()).flatMap(([projectId, candidates]) => {
      const project = this.projects.get(projectId);
      return project?.organizationId === organizationId &&
        project.status === "active" &&
        project.activeConfigurationRevisionId !== null
        ? candidates
            .filter(
              (route) =>
                route.provider === provider &&
                route.connectionId === connectionId &&
                (route.resourceId === null || route.resourceId === resourceId),
            )
            .map((route) => Object.assign({}, route, { projectId }))
        : [];
    });
  }

  private findReceiptId(
    organizationId: string | undefined,
    deliveryId: string,
    signatureHash: string | null | undefined,
  ): string | undefined {
    if (organizationId === undefined) return undefined;
    const bySignature =
      signatureHash == null
        ? undefined
        : this.providerEventReceiptIdsBySignature.get(signatureHash);
    if (
      bySignature !== undefined &&
      this.providerEventReceipts.get(bySignature)?.organizationId === organizationId
    )
      return bySignature;
    return this.providerEventReceiptIdsByDelivery.get(
      triggerDeliveryKey(organizationId, deliveryId),
    );
  }

  private insertProviderEventReceipt(input: {
    organizationId: string;
    provider: ProviderEventReceiptRecord["provider"];
    connectionId: string | null;
    resourceId: string | null;
    input: {
      deliveryId: string;
      signatureHash?: string | null;
      providerApplicationId?: string | null;
      providerConfigurationVersion?: number | null;
      source: string;
      repo?: string | null;
      payload: unknown;
      receivedAt: Date;
      dropReason?: string;
      startedByUserId?: string;
    };
  }): ProviderEventReceiptRecord {
    const signature = input.input.signatureHash;
    if (signature != null && this.providerEventReceiptIdsBySignature.has(signature))
      throw new Error("provider receipt unavailable");
    const starter = input.input.startedByUserId;
    const receipt: ProviderEventReceiptRecord = {
      ...(starter === undefined ? {} : { startedByUserId: starter }),
      id: randomUUID(),
      organizationId: input.organizationId,
      provider: input.provider,
      connectionId: input.connectionId,
      resourceId: input.resourceId,
      deliveryId: input.input.deliveryId,
      signatureHash: input.input.signatureHash ?? null,
      providerApplicationId: input.input.providerApplicationId ?? null,
      providerConfigurationVersion: input.input.providerConfigurationVersion ?? null,
      source: input.input.source,
      repo: input.input.repo ?? null,
      payload: input.input.payload,
      receivedAt: input.input.receivedAt,
      droppedReason: input.input.dropReason ?? null,
      acceptedRoutes: null,
      payloadExpiryState: null,
      payloadExpiredAt: null,
      preRoutingDrop: null,
      manualReplayBinding: null,
    };
    this.providerEventReceipts.set(receipt.id, receipt);
    this.providerEventReceiptIdsByDelivery.set(
      triggerDeliveryKey(receipt.organizationId, receipt.deliveryId),
      receipt.id,
    );
    if (receipt.signatureHash !== null) {
      this.providerEventReceiptIdsBySignature.set(receipt.signatureHash, receipt.id);
    }
    return receipt;
  }

  private acceptUnsupportedLinearReceipt(
    input: ProviderEventEvidence,
    organizationId: string,
    connectionId: string,
  ): ProviderEventAcceptance {
    const previous = this.unsupportedLinearBudgets.get(organizationId);
    const window = unsupportedLinearWindow(input.receivedAt, previous?.window);
    const limit =
      this.options.unsupportedLinearReceiptsPerHour ?? DEFAULT_UNSUPPORTED_LINEAR_RECEIPTS_PER_HOUR;
    if (window.written >= limit) {
      return {
        status: "dropped",
        receiptId: input.deliveryId,
        reason: UNSUPPORTED_LINEAR_RATE_LIMITED,
      };
    }
    const receipt = this.insertProviderEventReceipt({
      provider: "linear",
      organizationId,
      connectionId,
      resourceId: null,
      input,
    });
    this.providerEventReceipts.set(receipt.id, { ...receipt, preRoutingDrop: "unsupported_event" });
    const receipts = previous?.receipts ?? new Map<string, UnsupportedLinearReceiptKey>();
    const { id, receivedAt, deliveryId, signatureHash } = receipt;
    receipts.set(id, { id, receivedAt, deliveryId, signatureHash });
    this.unsupportedLinearBudgets.set(organizationId, {
      window: { hour: window.hour, written: window.written + 1 },
      receipts,
    });
    if (receipts.size > UNSUPPORTED_LINEAR_RECEIPT_LIMIT) {
      this.pruneUnsupportedLinearReceipt(organizationId, receipts);
    }
    return { status: "dropped", receiptId: receipt.id, reason: "unsupported_event" };
  }

  private pruneUnsupportedLinearReceipt(
    organizationId: string,
    receipts: Map<string, UnsupportedLinearReceiptKey>,
  ) {
    let oldest: UnsupportedLinearReceiptKey | undefined;
    for (const receipt of receipts.values()) {
      if (
        oldest === undefined ||
        compareRunsNewestFirst(receiptOrder(receipt), receiptOrder(oldest)) > 0
      ) {
        oldest = receipt;
      }
    }
    if (oldest === undefined) return;
    receipts.delete(oldest.id);
    this.providerEventReceipts.delete(oldest.id);
    this.providerEventReceiptIdsByDelivery.delete(
      triggerDeliveryKey(organizationId, oldest.deliveryId),
    );
    if (oldest.signatureHash !== null)
      this.providerEventReceiptIdsBySignature.delete(oldest.signatureHash);
  }

  private readMachine(id: string): MachineRecord {
    const machine = this.machines.get(id);

    if (machine === undefined) {
      throw new Error(`machine not found: ${id}`);
    }

    return machine;
  }

  private readAgentExecution(id: string): AgentExecutionRecord {
    const execution = this.agentExecutions.get(id);

    if (execution === undefined) {
      throw new Error(`agent execution not found: ${id}`);
    }

    return execution;
  }
}

function acceptedManualEvent(
  input: PersistManualEventInput,
  receipt: ProviderEventReceiptRecord,
  route: { configurationRevisionId: string },
): ManualEventPersistence {
  return {
    status: "accepted" as const,
    event: {
      providerEventReceiptId: receipt.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      configurationRevisionId: route.configurationRevisionId,
      deliveryId: input.deliveryId,
      source: input.source,
      payload: input.payload,
      receivedAt: input.receivedAt,
      connectionId: input.connectionId ?? null,
      resourceId: input.resourceId ?? null,
    },
  };
}

function newAcceptedTriggerRun(
  input: CreateAcceptedTriggerRunInput,
  now: Date,
): AcceptedTriggerRunRecord {
  return {
    conversation: structuredClone(input.conversation ?? null),
    id: input.id ?? randomUUID(),
    organizationId: input.organizationId,
    projectId: input.projectId,
    configurationRevisionId: input.configurationRevisionId,
    providerEventReceiptId: input.providerEventReceiptId,
    configuredTriggerName: input.configuredTriggerName,
    outcome: "accepted",
    status: "running",
    prompt: input.prompt,
    inputs: freezeEvidence(input.inputs),
    values: freezeEvidence(input.values ?? {}),
    triggerContext: freezeEvidence(input.triggerContext),
    outputContext: freezeEvidence(input.outputContext),
    deadlineAt: input.deadlineAt,
    deadlineKind: null,
    failureReason: null,
    reactionState: null,
    terminalNotificationPendingAt: null,
    terminalNotificationDeliveredAt: null,
    terminalNotificationLeaseExpiresAt: null,
    terminalNotificationAttempts: 0,
    terminalNotificationNextAttemptAt: null,
    terminalNotificationAbandonedAt: null,
    createdAt: now,
    completedAt: null,
  };
}

function terminalNotificationDue(run: AcceptedTriggerRunRecord, now: Date): boolean {
  return (
    run.terminalNotificationAbandonedAt == null &&
    (run.terminalNotificationNextAttemptAt == null || run.terminalNotificationNextAttemptAt <= now)
  );
}

function initialAgentExecutionPayload(input: InsertAgentExecutionInput) {
  return {
    result: input.result ?? null,
    triggerContext: input.triggerContext,
    outputContext: input.outputContext,
    reactionState: input.reactionState ?? null,
    configurationRevisionId: input.configurationRevisionId,
    completionTokenHash: input.completionTokenHash ?? null,
    replyClaimedAt: null,
    replyClaimCount: 0,
    outputEmissions: {},
    outputDeliveryAttempts: {},
    launchIntent: input.launchIntent ?? null,
    usedTemporaryCredentials: temporaryCredentialFact(input.launchIntent ?? null),
    launchIntentExpiredAt: null,
    launchRunId: null,
    launchAgent: null,
    daemonId: input.daemonId ?? null,
    daemonAgentId: null,
    workflowStepRunId: input.workflowStepRunId ?? null,
  };
}

function agentExecutionDeadlineConditionFailed(
  execution: AgentExecutionRecord,
  condition: TransitionAgentExecutionFields["deadlineCondition"],
): boolean {
  if (condition === undefined) return false;
  const current = condition.kind === "hard" ? execution.deadlineAt : execution.idleDeadlineAt;
  return (
    current?.getTime() !== condition.deadlineAt.getTime() ||
    current.getTime() > condition.observedAt.getTime()
  );
}

function hasCompletedHubActionAcknowledgements(
  acknowledgements: AgentExecutionHubAcknowledgements,
): boolean {
  return !(
    acknowledgements.terminalAt === null ||
    acknowledgements.idleAt === null ||
    acknowledgements.finishExecutionCall === null ||
    acknowledgements.finishExecutionCall.status !== "completed"
  );
}

function applyFinishExecutionAcknowledgement(
  updatedAcknowledgements: AgentExecutionHubAcknowledgements,
  acknowledgement: Extract<AgentExecutionHubAcknowledgementInput, { kind: "finish_execution" }>,
): void {
  const previous = updatedAcknowledgements.finishExecutionCall;
  if (
    previous === undefined ||
    previous === null ||
    (previous.status !== "completed" &&
      (acknowledgement.status === "completed" ||
        acknowledgement.observedAt.getTime() > previous.observedAt.getTime()))
  ) {
    updatedAcknowledgements.finishExecutionCall = {
      callId: acknowledgement.callId ?? null,
      status: acknowledgement.status,
      observedAt: acknowledgement.observedAt,
    };
  }
}

function emptyHubActionAcknowledgements(): AgentExecutionHubAcknowledgements {
  return { terminalAt: null, idleAt: null, finishExecutionCall: null };
}

type MemoryEventInput =
  | AcceptGitHubEventInput
  | AcceptDiscordEventInput
  | AcceptSlackEventInput
  | AcceptLinearEventInput;

interface MemoryEventBinding {
  input: MemoryEventInput;
  organizationId: string | undefined;
  connectionId: string | undefined;
  resourceId: string | null;
  reason: string | undefined;
}

interface BoundMemoryEvent extends MemoryEventBinding {
  organizationId: string;
  connectionId: string;
}

type MemoryEventRouting = Omit<BoundMemoryEvent, "reason"> & {
  provider: ReturnType<typeof providerForInput>;
};

function providerForInput(input: MemoryEventInput): "github" | "discord" | "slack" | "linear" {
  if ("installationId" in input) return "github";
  if ("guildId" in input) return "discord";
  return "teamId" in input ? "slack" : "linear";
}

function githubDropReason(
  input: AcceptGitHubEventInput,
  binding: GitHubConnectionRecord | undefined,
): string | undefined {
  if (input.dropReason !== undefined) return input.dropReason;
  if (binding === undefined) return "github_unbound";
  if (binding.status === "suspended") return "configuration_unavailable";
  return undefined;
}

function discordDropReason(
  input: AcceptDiscordEventInput,
  binding: DiscordConnectionRecord | undefined,
): string | undefined {
  if (input.dropReason !== undefined) return input.dropReason;
  if (binding === undefined) return "discord_unbound";
  return undefined;
}

function slackDropReason(
  input: AcceptSlackEventInput,
  binding: SlackConnectionRecord | undefined,
): string | undefined {
  if (input.dropReason !== undefined) return input.dropReason;
  if (binding === undefined) return "slack_unbound";
  return undefined;
}

function linearDropReason(
  input: AcceptLinearEventInput,
  binding: LinearConnectionRecord | undefined,
): string | undefined {
  if (input.dropReason !== undefined) return input.dropReason;
  if (binding === undefined) return "linear_unbound";
  if (linearConnectionRequiresReauthorization(binding, input.receivedAt)) {
    return "configuration_unavailable";
  }
  return undefined;
}

type MemoryGitHubSync = GitHubLifecycleReceiptClaimInput &
  Pick<
    GitHubSyncPayloadEvidence,
    "id" | "connectionId" | "retryAt" | "settledAt" | "payloadExpiredAt"
  > & { auditLink: GitHubSyncAuditLink | null };

function isRunningAcceptedWorkflowRun(
  run: TriggerRunRecord | undefined,
): run is AcceptedTriggerRunRecord & { status: "running" } {
  return run !== undefined && run.outcome === "accepted" && run.status === "running";
}

function workflowStepExecutionDeadlines(
  input: WorkflowStepExecutionInput,
  run: AcceptedTriggerRunRecord,
) {
  const deadlineAt = new Date(
    Math.min(input.execution.deadlineAt.getTime(), run.deadlineAt.getTime()),
  );
  const idleDeadlineAt = new Date(
    Math.min(input.execution.idleDeadlineAt.getTime(), deadlineAt.getTime()),
  );
  return { deadlineAt, idleDeadlineAt };
}

function workflowStepReservationDenied(
  step: WorkflowStepRunRecord,
  meter: string,
  limit: number,
  usage: { used: number } | undefined,
) {
  return {
    stepRun: step,
    execution: undefined,
    created: false,
    reservationDenied: { meter, limit, current: usage?.used ?? 0 },
  };
}

function isCompletedWorkflowStep(step: WorkflowStepRunRecord) {
  return step.status === "succeeded" || step.status === "failed" || step.status === "timed_out";
}

/** Newest first: the first run seen is the latest, and only runs inside the window are tallied. */
function tallyTriggerRun(summary: TriggerRunSummary, run: TriggerRunRecord, since: Date) {
  summary.latest ??= { id: run.id, status: run.status, createdAt: run.createdAt };
  if (run.createdAt < since) return;
  summary.total += 1;
  if (FAILED_RUN_STATUSES.has(run.status)) summary.failed += 1;
}

function isUnfinishedWorkflowStep(step: WorkflowStepRunRecord) {
  return step.status === "pending" || step.status === "running";
}

function shouldProjectLinkedWorkflowStep(run: TriggerRunRecord | undefined) {
  return run?.payloadExpiredAt != null || run?.status === "canceled";
}

function linkedWorkflowStep(
  step: WorkflowStepRunRecord,
  execution: AgentExecutionRecord,
  executionId: string,
  dispatchIntent: LaunchMachineIntent | undefined,
) {
  return {
    ...step,
    status:
      step.status === "succeeded" || step.status === "failed" || step.status === "timed_out"
        ? step.status
        : ("running" as const),
    agentExecutionId: executionId,
    startedAt: step.startedAt ?? execution.startedAt,
    ...(dispatchIntent === undefined ? {} : { dispatchIntent }),
  };
}

function canFinishWorkflowStep(
  run: TriggerRunRecord | undefined,
  transitioned: TransitionAgentExecutionResult,
  execution: AgentExecutionRecord,
) {
  return (
    run?.status !== "canceled" &&
    (transitioned.transitioned || isTerminalAgentExecutionStatus(execution.status))
  );
}

function workflowStepCompletionFields(
  step: WorkflowStepRunRecord,
  input: WorkflowAgentCompletionInput,
) {
  return {
    output: freezeEvidence(input.stepOutput !== undefined ? input.stepOutput : input.result),
    failureReason: input.failureReason ?? null,
    deadlineKind: input.deadlineKind ?? step.deadlineKind,
  };
}

function workflowRunFailureStatus(input: WorkflowAgentCompletionInput) {
  const stepStatus = input.stepStatus;
  return input.deadlineKind !== undefined ? "timed_out" : stepStatus;
}

function stepTimeoutReason(deadlineKind: Exclude<WorkflowDeadlineKind, "whole_run">) {
  return deadlineKind === "step_idle" ? "step_idle_timeout" : "step_hard_timeout";
}

function canRecoverWorkflowWakeup(
  run: TriggerRunRecord,
  now: Date,
  excludedRunIds: readonly string[],
) {
  if (run.status !== "running" || run.payloadExpiredAt != null || run.deadlineAt <= now)
    return false;
  return !excludedRunIds.includes(run.id);
}

function workflowDeadlineKind(
  execution: AgentExecutionRecord | undefined,
  step: WorkflowStepRunRecord,
  run: AcceptedTriggerRunRecord,
  observedAt: Date,
): WorkflowDeadlineKind | undefined {
  if (run.status === "running" && run.deadlineAt <= observedAt) return "whole_run";
  const hardDeadline = execution?.deadlineAt ?? step.deadlineAt;
  const idleDeadline = execution?.idleDeadlineAt ?? step.idleDeadlineAt;
  return workflowStepDeadlineKind(hardDeadline, idleDeadline, observedAt);
}

function workflowStepDeadlineKind(
  hardDeadline: Date | null | undefined,
  idleDeadline: Date | null | undefined,
  observedAt: Date,
) {
  if (hardDeadline != null && hardDeadline <= observedAt) {
    return idleDeadline != null && idleDeadline <= observedAt && idleDeadline < hardDeadline
      ? "step_idle"
      : "step_hard";
  }
  return idleDeadline != null && idleDeadline <= observedAt ? "step_idle" : undefined;
}

function capIdleDeadline(
  idleDeadlineAt: Date | null | undefined,
  deadlineAt: Date | null,
): Date | null {
  if (idleDeadlineAt === null || idleDeadlineAt === undefined || deadlineAt === null) {
    return idleDeadlineAt ?? null;
  }
  return new Date(Math.min(idleDeadlineAt.getTime(), deadlineAt.getTime()));
}

function isTerminalAgentExecutionStatus(status: AgentExecutionStatus): boolean {
  return status === "succeeded" || status === "failed";
}

function triggerDeliveryKey(organizationId: string, deliveryId: string): string {
  return `${organizationId}:${deliveryId}`;
}

function freezeEvidence<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeEvidence(child);
  return Object.freeze(value);
}

function hasBoundWebhookEvidence(evidence: unknown, id: string): boolean {
  return (
    typeof evidence === "object" &&
    evidence !== null &&
    "triggerId" in evidence &&
    evidence.triggerId === id
  );
}

interface RunStopAttempt {
  approvedPeerIds: string[];
  attemptId: string;
  requestedAt: string;
}

function hasCompletedCanceledInterrupt(execution: AgentExecutionRecord): boolean {
  return (
    execution.hubAction === "interrupt" &&
    execution.hubActionCompletedAt !== null &&
    isCanceledExecution(execution)
  );
}

function runStopCleanupState(
  status: TriggerRunRecord["status"],
  pending: boolean,
  outcomes: ReadonlySet<NonNullable<StopInterruptState["outcome"]>>,
  steps: readonly WorkflowStepRunRecord[],
): StopCleanupState {
  let cleanupState: StopCleanupState = "not_needed";
  if (status === "canceled") {
    if (pending) cleanupState = "waiting_for_daemon";
    else if (outcomes.has("delivery_unconfirmed")) cleanupState = "delivery_unconfirmed";
    else if (outcomes.has("target_gone")) cleanupState = "target_gone";
    else if (
      outcomes.has("confirmed") ||
      outcomes.has("coalesced") ||
      steps.some(
        (step) =>
          step.status === "canceled" &&
          step.output !== null &&
          typeof step.output === "object" &&
          "exit_code" in step.output,
      )
    )
      cleanupState = "confirmed";
  }
  return cleanupState;
}

function stopCleanupPending(
  owned: readonly AgentExecutionRecord[],
  steps: readonly WorkflowStepRunRecord[],
): boolean {
  return (
    steps.some(scriptCleanupPending) ||
    owned.some(
      ({ hubAction, hubActionCompletedAt }) => hubAction !== null && hubActionCompletedAt === null,
    )
  );
}

function scriptCleanupPending(step: WorkflowStepRunRecord): boolean {
  const output = step.output;
  return (
    (step.status === "succeeded" ||
      step.status === "failed" ||
      step.status === "timed_out" ||
      step.status === "canceled") &&
    step.agentExecutionId === null &&
    output !== null &&
    typeof output === "object" &&
    (("daemon_id" in output && output.daemon_id != null) || "cleanup" in output)
  );
}

function isOpenTimelineRun(run: TriggerRunRecord | undefined, organizationId: string): boolean {
  return (
    run?.organizationId === organizationId &&
    run.outcome === "accepted" &&
    run.payloadExpiredAt == null
  );
}

function executionTransitionFields(
  input: WorkflowAgentCompletionInput,
): TransitionAgentExecutionFields {
  return {
    result: input.result,
    ...(input.completedByAgent === undefined ? {} : { completedByAgent: input.completedByAgent }),
    ...(input.deadlineCondition === undefined
      ? {}
      : { deadlineCondition: input.deadlineCondition }),
    ...(input.hubAction === undefined ? {} : { hubAction: input.hubAction }),
  };
}

function organizationRunAgent(
  run: TriggerRunRecord,
  step: WorkflowStepRunRecord | undefined,
  execution: AgentExecutionRecord | undefined,
) {
  return run.payloadExpiredAt == null
    ? launchedAgent(execution?.launchIntent?.agent)
    : (launchedAgent(step?.payloadSummary) ?? launchedAgent(execution?.launchAgent));
}

function hasPendingRunNotification(run: TriggerRunRecord): boolean {
  return (
    run.outcome === "accepted" &&
    (run.terminalNotificationLeaseExpiresAt !== null ||
      (run.terminalNotificationPendingAt !== null && run.terminalNotificationDeliveredAt === null))
  );
}

function isRunExecutionUnfinished(execution: AgentExecutionRecord): boolean {
  return (
    !isTerminalAgentExecutionStatus(execution.status) ||
    execution.completedAt === null ||
    (execution.hubAction !== null && execution.hubActionCompletedAt === null) ||
    Object.values(execution.outputDeliveryAttempts).some((attempt) => attempt.status === "pending")
  );
}

// Milliseconds only, unlike PostgreSQL. The packaged embedded database runs the SQL path; this
// store is for tests.
function receiptOrder(receipt: Pick<ProviderEventReceiptRecord, "receivedAt" | "id">) {
  return { micros: BigInt(receipt.receivedAt.getTime()) * 1000n, id: receipt.id };
}

function runOrder(run: { createdAt: Date; id: string }) {
  return { micros: BigInt(run.createdAt.getTime()) * 1000n, id: run.id };
}

function sliceActivityRuns(
  records: ProjectActivityRunListRecord[],
  request: ActivityRunPageRequest,
): ProjectActivityRunListRecord[] {
  const bound = request.position;
  const boundMicros =
    bound === undefined ? undefined : activityTimestampMicros(bound.key.createdAt);
  const inRange = records.filter(({ run }) => {
    if (bound === undefined || boundMicros === undefined) return true;
    const order = compareRunsNewestFirst(runOrder(run), {
      micros: boundMicros,
      id: bound.key.id,
    });
    return bound.direction === "before" ? order > 0 : order < 0;
  });
  return bound?.direction === "after"
    ? inRange.slice(Math.max(0, inRange.length - request.limit))
    : inRange.slice(0, request.limit);
}
