import { isOfflineReason } from "../daemons/offline-mark.js";
import type { OrganizationRole } from "../auth/organization-contract.js";
import { OrganizationTriggerNotFoundError } from "../db/errors.js";
import { startedThroughApi, testOf } from "../reruns/delivery.js";
import type { ApprovalDecision } from "../workflows/wait-output.js";
import type { DecideWaitStep, WaitDecisionResult } from "../workflows/wait-step.js";
import type { RerunActor, RerunCheck, RerunResult, RunReruns } from "../reruns/rerun.js";
import type {
  TestActor,
  TestEventList,
  TurnedAwayList,
  TestResult,
  TestRuns,
  TestStart,
} from "../test-runs/service.js";
import { SlackPickerService } from "./slack/picker-service.js";
import type { AuthServer } from "../auth/server.js";
import type { QueryResult } from "../db/runtime/index.js";
import { capabilitiesFor } from "../auth/organization-policy.js";
import type {
  ActivityRunKey,
  Database,
  OrganizationConnectionUsage,
  DeletedOrganizationTriggerRecord,
  OrganizationTriggerRecord,
  ProjectActivityRunListRecord,
  TriggerRunRecord,
} from "../db/types.js";
import { readRunDaemonWait } from "./run-daemon-wait.js";
import { listFlags, readRunConcurrencyNote } from "./run-queue.js";
import { canControlRun, type RunStopActor, type StopRun } from "./run-stop.js";
import { resolveRouteTenant } from "../projects/access.js";
import { ProjectCommandError } from "../projects/command-error.js";
import {
  parseProjectConfiguration,
  type DaemonAgentConfigurationValidator,
} from "../configuration/store.js";
import { isAgentStep } from "../config/compiler.js";
import { scriptRerunBlockedReason } from "./run-now-reason.js";
import {
  describeTriggerEvent,
  projectTriggerForm,
  type TriggerFormValue,
} from "./configuration/editor.js";
import { describeTriggerYaml, literalPathReader } from "./configuration/describe.js";
import { readTriggerLimits, resumeTrigger } from "../limits/status.js";
import { CONFIGURED_EVENT, declaredTriggerEvent, declaresReusedEvent } from "./event-key.js";
import { runTriggerBulkAction } from "./bulk.js";
import { readTriggerHistory, restoreTriggerRevision } from "./history.js";
import type { TriggerBulkAction } from "./bulk-contract.js";
import { OrganizationTriggerStore } from "./store.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { triggerConcurrency, triggerRunFacts } from "./run-facts.js";
import { memberTimelineData } from "../run-timeline/member-redaction.js";
import { triggerStepsView, type TriggerStepsView } from "./step-view.js";
import { notificationStatusView, type NotificationStatusView } from "./notification-status.js";
import {
  activityCursorScope,
  decodeActivityCursor,
  droppedActivityCursorScope,
  encodeActivityCursor,
} from "./activity-cursor.js";
import type { ActivityFilters, DroppedActivityFilters } from "./activity-query.js";
import { decodeTriggerCursor, encodeTriggerCursor, triggerCursorScope } from "./trigger-cursor.js";
import { triggerSearchSchema, type TriggerSearch } from "./trigger-query.js";
import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "../components/app/page-size.js";
import { summarizeRecentRuns, type RecentRuns } from "./recent-runs.js";
import { summarizeTrigger } from "../projects/activity-summary.js";
import { activityRunDetailView, readActivityExecutions } from "../projects/activity-run-view.js";
import { isRunTimelineExpired, retentionCutoff } from "../run-timeline/retention.js";
import { passStepId, timelineStepId } from "../run-timeline/data.js";
import { describePasses } from "./run-passes.js";
import type { RunTimelineReconciler } from "../run-timeline/reconcile.js";
import type { RunProgressSettings } from "../run-progress/settings.js";
import type { RunDetailSnapshot, RunEventPage } from "./run-events.js";
import type { RunTimelineState } from "../run-timeline/store.js";
import type { DispatchResolvedManualRun } from "../public-operations/manual-dispatch.js";
import type { DispatchManualRunResult } from "../public-operations/types.js";
import type { ManualDispatchIdentity } from "../public-operations/manual-replay.js";
import { readRunNowTarget, runNowEligibility, type RunNowEligibility } from "./run-now-target.js";
import { logger } from "../logger.js";
import { legacyRunScope } from "./legacy-scope.js";
import { z } from "zod";

const DAY_MS = 24 * 60 * 60_000;
const ACTIVITY_RANGE_DAYS = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 } as const;
const NOTIFICATION_EVENT = "github.notification";
const triggerIdSchema = z.uuid();

type DashboardTenant = Awaited<ReturnType<typeof resolveRouteTenant>>["tenant"];
type DashboardAccount = Awaited<ReturnType<typeof resolveRouteTenant>>["account"];

type RouteTenant = Awaited<ReturnType<typeof resolveRouteTenant>>["tenant"];

interface RunNowViewer {
  /** Who is asking, marked as able to start a script when they are a verified owner or admin. */
  identity(): Promise<ManualDispatchIdentity>;
  /** The same person as a verified one would be, to tell them when verification is what is missing. */
  asVerified: ManualDispatchIdentity | undefined;
  /** True unless this Hub requires a verified mail address and the viewer's is not. */
  emailAllowed(): Promise<boolean>;
}
type ActivityCursor = ReturnType<typeof decodeActivityCursor>;

interface ActorEmailQuery {
  query(sql: string, params: readonly unknown[]): Promise<QueryResult<{ email_verified: boolean }>>;
}

export interface TriggerDashboardOptions {
  stopRun?: StopRun;
  decideWaitStep?: DecideWaitStep;
  runReruns?: RunReruns;
  testRuns?: TestRuns;
  dispatchManualRun?: DispatchResolvedManualRun;
  verifiedActorEmailRequired?: boolean;
  databaseQuery?: ActorEmailQuery | undefined;
  /** True when this Hub has a token for the GitHub notification poll. The token never leaves it. */
  githubNotificationsEnabled?: boolean;
  progressMessagesEnabled?: boolean;
  /** Seconds between polls, as configured. Shown on the status card. */
  githubNotificationsPollSeconds?: number;
  now?: () => Date;
  runProgress?: Pick<
    RunProgressSettings,
    "runTimelineEnabled" | "runStreamEnabled" | "retentionDays" | "progressMessagesEnabled"
  >;
  reconciler?: Pick<RunTimelineReconciler, "reconcileBeforeTerminal">;
}

interface TriggerScope {
  organizationSlug: string;
  triggerId: string;
}

export class TriggerDashboard {
  private readonly slackPicker = new SlackPickerService();
  private readonly progressMessagesEnabled: boolean;

  constructor(
    private readonly database: Database,
    private readonly auth: AuthServer,
    private readonly agentValidator: DaemonAgentConfigurationValidator,
    private readonly options: TriggerDashboardOptions = {},
  ) {
    this.progressMessagesEnabled =
      options.progressMessagesEnabled ?? options.runProgress?.progressMessagesEnabled ?? false;
  }

  /** Only an organization that uses the event sees the poll's health. */
  private async notificationStatus(
    organizationId: string,
    configured: boolean,
  ): Promise<NotificationStatusView | undefined> {
    if (!configured) return undefined;
    const now = (this.options.now ?? (() => new Date()))();
    const store = this.database.githubNotifications;
    const [status, delivered24h] = await Promise.all([
      store.readStatus(),
      store.countDelivered(organizationId, new Date(now.getTime() - DAY_MS)),
    ]);
    return notificationStatusView({
      enabled: this.options.githubNotificationsEnabled === true,
      ...(this.options.githubNotificationsPollSeconds === undefined
        ? {}
        : { pollIntervalSeconds: this.options.githubNotificationsPollSeconds }),
      status,
      delivered24h,
      now,
    });
  }

  async snapshot(request: Request, organizationSlug: string) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    return this.snapshotData(tenant, store, await store.list(), { account, includeActivity: true });
  }

  /** One trigger for its page. Anyone in the organization may read it; a member gets a summary. */
  async readSnapshot(request: Request, organizationSlug: string, triggerId: string) {
    return this.singleTriggerSnapshot(request, organizationSlug, triggerId, {
      requireManage: false,
    });
  }

  /** One trigger with the configuration the editor needs, for people who can change it. */
  async editorSnapshot(request: Request, organizationSlug: string, triggerId: string) {
    return this.singleTriggerSnapshot(request, organizationSlug, triggerId, {
      requireManage: true,
    });
  }

  private async singleTriggerSnapshot(
    request: Request,
    organizationSlug: string,
    triggerId: string,
    { requireManage }: { requireManage: boolean },
  ) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (requireManage && !capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    const trigger = triggerIdSchema.safeParse(triggerId).success
      ? await store.find(triggerId)
      : undefined;
    return this.snapshotData(tenant, store, trigger === undefined ? [] : [trigger], {
      account,
      includeActivity: false,
      hasNotifications: false,
    });
  }

  async triggerSteps(
    request: Request,
    organizationSlug: string,
    triggerId: string,
    { redacted = false }: { redacted?: boolean } = {},
  ): Promise<TriggerStepsView | null> {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    const trigger = triggerIdSchema.safeParse(triggerId).success
      ? await store.find(triggerId)
      : undefined;
    if (trigger === undefined) return null;
    const detail = capabilitiesFor(tenant.membership.role).manageResources && !redacted;
    const view = triggerStepsView((await store.activeRevision(trigger)).yaml, { detail });
    return detail || view.status !== "ready" ? view : { ...view, redacted: true };
  }

  async triggerPage(request: Request, organizationSlug: string, input: TriggerSearch) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const organizationId = tenant.organization.id;
    const store = new OrganizationTriggerStore(this.database, organizationId, this.agentValidator);
    const search = triggerSearchSchema.parse(input);
    const { state, provider, q, cursor } = search;
    const limit = search.size ?? DEFAULT_PAGE_SIZE;
    const scope = triggerCursorScope(organizationId, limit, search);
    const read = (position: ReturnType<typeof decodeTriggerCursor>) =>
      this.database.listOrganizationTriggerPage(organizationId, {
        limit,
        ...(state === undefined ? {} : { enabled: state === "enabled" }),
        ...(provider === undefined ? {} : { provider }),
        ...(q === undefined ? {} : { nameContains: q }),
        ...(position === undefined ? {} : { position }),
      });
    const position = decodeTriggerCursor(cursor, scope);
    const [requested, hasNotifications] = await Promise.all([
      read(position),
      this.database.hasOrganizationTriggerEvent(organizationId, NOTIFICATION_EVENT),
    ]);
    const page =
      requested.records.length === 0 && position !== undefined ? await read(undefined) : requested;
    return {
      ...(await this.snapshotData(tenant, store, page.records, {
        account,
        includeActivity: true,
        hasNotifications,
      })),
      nextCursor: page.next === null ? null : encodeTriggerCursor("next", page.next, scope),
      previousCursor:
        page.previous === null ? null : encodeTriggerCursor("previous", page.previous, scope),
    };
  }

  private async snapshotData(
    tenant: DashboardTenant,
    store: OrganizationTriggerStore,
    triggers: readonly OrganizationTriggerRecord[],
    {
      account,
      includeActivity,
      hasNotifications,
    }: { account: DashboardAccount; includeActivity: boolean; hasNotifications?: boolean },
  ) {
    const now = this.options.now?.() ?? new Date();
    const canManage = capabilitiesFor(tenant.membership.role).manageResources;
    const viewer = this.runNowViewer(tenant.organization.id, account, tenant.membership.role);
    const [storedKeys, daemons, connections, triggerViews] = await Promise.all([
      // Names and hosts only, and only to those who may change triggers.
      canManage ? this.database.storedKeys.list(tenant.organization.id) : [],
      this.database.listDaemonsForOrganization(tenant.organization.id),
      this.database.organizationConnectionUsage(tenant.organization.id),
      Promise.all(
        triggers.map(async (trigger) => {
          const own = includeActivity ? await this.activityForTrigger(trigger) : [];
          // A test says nothing about how the trigger's last real run went.
          const real = own.filter((run) => run.test !== true);
          const latest = real.reduce<(typeof own)[number] | undefined>(
            (found, run) =>
              found === undefined || run.receivedAt > found.receivedAt ? run : found,
            undefined,
          );
          const view = await triggerView({
            store,
            trigger,
            lastTriggered: latest,
            recentRuns: summarizeRecentRuns(real, now),
            canManage,
          });
          return { ...view, runNow: await this.runNowFor(trigger, view, viewer) };
        }),
      ),
    ]);
    const notifications = await this.notificationStatus(
      tenant.organization.id,
      hasNotifications ?? triggerViews.some(({ event }) => event === NOTIFICATION_EVENT),
    );
    return {
      organization: tenant.organization,
      canManage,
      progressMessagesEnabled: this.progressMessagesEnabled,
      triggers: triggerViews,
      ...(notifications === undefined ? {} : { notifications }),
      // Only a daemon that can run agents is a target; one enrolled without `hub.execute` would
      // be refused at save, and Home says how to grant it.
      daemons: daemons
        .filter(
          ({ status, permissions }) => status === "active" && permissions.includes("hub.execute"),
        )
        .map(({ id, slug, presence }) => ({ id, slug, presence })),
      connections: connectionViews(connections),
      storedKeys: storedKeys.map(({ name, hosts }) => ({ name, hosts })),
    };
  }
  async runDetail(
    request: Request,
    organizationSlug: string,
    runId: string,
  ): Promise<RunDetailSnapshot | null> {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const run = await this.database.findTriggerRunForOrganization(tenant.organization.id, runId);
    if (run === undefined) return null;
    const forMember = !capabilitiesFor(tenant.membership.role).manageResources;
    const detail = await this.runDetailForProject(
      { organizationId: tenant.organization.id, projectId: run.projectId, runId },
      forMember,
    );
    if (detail === null) return null;
    const { canDecide, canAuthorizeStop } = this.runPermissions(
      {
        organizationId: tenant.organization.id,
        role: tenant.membership.role,
        userId: account.account.id,
      },
      run,
    );
    const reruns = await this.database.reruns.list(tenant.organization.id, runId);
    const stopDetails = shouldReadStopDetails(detail, canAuthorizeStop)
      ? await this.database.readRunStopDetails(tenant.organization.id, runId)
      : undefined;
    const canStop =
      canAuthorizeStop &&
      (detail.timeline.status === "running" || stopDetails?.retryAttemptId != null);
    return {
      ...detail,
      canStop,
      canDecide,
      ...(await this.triggerVersionField(run, forMember)),
      ...(await this.heldFields(tenant.organization.id, runId, detail.run.test)),
      ...(await this.rerunBlockedField(tenant, account, runId)),
      ...(await this.noAgentField(run, detail.run.prompt)),
      ...(stopDetails === undefined ? {} : { stopDetails }),
      ...(reruns.length === 0
        ? {}
        : {
            reruns: reruns.map((rerun) => ({
              runId: rerun.runId,
              createdAt: rerun.createdAt.toISOString(),
            })),
          }),
    };
  }

  private async heldFields(organizationId: string, runId: string, test?: { held: boolean }) {
    if (test?.held !== true) return {};
    const held = await this.database.heldReplies.list(organizationId, runId);
    return {
      held: held.map((message) =>
        Object.assign({}, message, { createdAt: message.createdAt.toISOString() }),
      ),
    };
  }

  private runPermissions(actor: RunStopActor, run: TriggerRunRecord) {
    const controls = canControlRun(actor, run);
    return {
      canDecide: controls && this.options.decideWaitStep !== undefined,
      canAuthorizeStop: controls && this.options.stopRun !== undefined,
    };
  }

  async checkRerun(request: Request, organizationSlug: string, runId: string): Promise<RerunCheck> {
    const actor = await this.rerunActor(request, organizationSlug);
    return this.requireRunReruns().check(actor, runId);
  }

  async rerun(
    request: Request,
    {
      organizationSlug,
      runId,
      requestKey,
    }: { organizationSlug: string; runId: string; requestKey: string },
  ): Promise<RerunResult> {
    if (this.auth.rejectCookieMutation(request, { requireOrigin: true }) !== undefined) {
      return { status: "refused", reason: "not_allowed" };
    }
    const actor = await this.rerunActor(request, organizationSlug);
    return this.requireRunReruns().rerun(actor, runId, requestKey);
  }

  async testEvents(
    request: Request,
    organizationSlug: string,
    triggerId: string,
  ): Promise<TestEventList> {
    const { actor, name } = await this.testTarget(request, organizationSlug, triggerId);
    if (name === undefined) return { status: "trigger_not_found" };
    return this.requireTestRuns().events(actor, name);
  }

  async turnedAwayEvents(
    request: Request,
    organizationSlug: string,
    triggerId: string,
  ): Promise<TurnedAwayList> {
    const { actor, name } = await this.testTarget(request, organizationSlug, triggerId);
    if (name === undefined) return { status: "trigger_not_found" };
    return this.requireTestRuns().turnedAway(actor, name);
  }

  async startTest(
    request: Request,
    { organizationSlug, triggerId, ...test }: TestStart & TriggerScope,
  ): Promise<TestResult> {
    if (this.auth.rejectCookieMutation(request, { requireOrigin: true }) !== undefined) {
      return { status: "refused", reason: "not_allowed" };
    }
    const { actor, name } = await this.testTarget(request, organizationSlug, triggerId);
    if (name === undefined) return { status: "trigger_not_found" };
    return this.requireTestRuns().start(actor, name, test);
  }

  private async testTarget(request: Request, organizationSlug: string, triggerId: string) {
    const actor: TestActor = await this.rerunActor(request, organizationSlug);
    const { organizationId } = actor;
    const trigger = await this.database.findOrganizationTrigger(organizationId, triggerId);
    return { actor, name: trigger?.name };
  }

  private requireTestRuns(): TestRuns {
    if (this.options.testRuns === undefined) throw new Error("testing a trigger is unavailable");
    return this.options.testRuns;
  }

  private requireRunReruns(): RunReruns {
    if (this.options.runReruns === undefined) throw new Error("running again is unavailable");
    return this.options.runReruns;
  }

  private async rerunActor(request: Request, organizationSlug: string): Promise<RerunActor> {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    return this.accountRerunActor(tenant, account);
  }

  private accountRerunActor(tenant: RouteTenant, account: DashboardAccount): RerunActor {
    const viewer = this.runNowViewer(tenant.organization.id, account, tenant.membership.role);
    return {
      organizationId: tenant.organization.id,
      userId: account.account.id,
      manager: capabilitiesFor(tenant.membership.role).manageResources,
      canRead: () => true,
      manualIdentity: async () => ((await viewer.emailAllowed()) ? viewer.identity() : undefined),
    };
  }

  /** Said before the click, so Run again is not offered to someone it would only refuse. */
  private async rerunBlockedField(tenant: RouteTenant, account: DashboardAccount, runId: string) {
    const actor = this.accountRerunActor(tenant, account);
    // A trigger which cannot be read must not take the run page with it; the dialog still checks.
    const blocked = await this.options.runReruns
      ?.scriptBlock(actor, runId)
      .catch((error: unknown) => {
        logger.warn({ err: error, runId }, "run again availability unreadable");
        return undefined;
      });
    if (blocked === undefined) return {};
    const { id, email } = account.account;
    const canManage = actor.manager;
    const mustVerify =
      this.options.verifiedActorEmailRequired === true ||
      (canManage && blocked.allowed.includes(email.toLowerCase()));
    const unverified = mustVerify && !(await this.hasVerifiedActorEmail(id, email));
    return {
      rerunBlocked: {
        triggerId: blocked.triggerId,
        reason: scriptRerunBlockedReason({ unverified, canManage }),
      },
    };
  }

  private async daemonWaitField(
    status: string,
    executions: Parameters<typeof readRunDaemonWait>[1],
    triggerRunId: string,
  ) {
    if (status !== "running") return {};
    const steps = await this.database.listWorkflowStepRunsForTriggerRun(triggerRunId);
    const daemonWait = await readRunDaemonWait(this.database, executions, steps);
    return daemonWait === undefined ? {} : { daemonWait };
  }

  async decideStep(
    request: Request,
    input: { organizationSlug: string; runId: string; stepId: string; decision: ApprovalDecision },
  ): Promise<WaitDecisionResult> {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug: input.organizationSlug,
    });
    if (this.options.decideWaitStep === undefined) throw new Error("approvals are unavailable");
    const actor = {
      organizationId: tenant.organization.id,
      role: tenant.membership.role,
      userId: account.account.id,
    };
    return this.options.decideWaitStep({
      organizationId: tenant.organization.id,
      runId: input.runId,
      stepId: input.stepId,
      decision: input.decision,
      decidedBy: account.account.email,
      mayDecide: (run) => canControlRun(actor, run),
    });
  }

  async stopRun({
    request,
    organizationSlug,
    runId,
    confirmedPeerCount,
    retryAttemptId,
  }: {
    request: Request;
    organizationSlug: string;
    runId: string;
    confirmedPeerCount: number;
    retryAttemptId?: string | undefined;
  }) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (this.options.stopRun === undefined) throw new Error("run stop is unavailable");
    return this.options.stopRun(
      {
        organizationId: tenant.organization.id,
        role: tenant.membership.role,
        userId: account.account.id,
      },
      runId,
      confirmedPeerCount,
      retryAttemptId,
    );
  }

  async runManualTrigger(
    request: Request,
    input: { organizationSlug: string; triggerId: string; deliveryKey: string; input?: unknown },
  ): Promise<DispatchManualRunResult | { status: "forbidden" }> {
    if (this.auth.rejectCookieMutation(request, { requireOrigin: true }) !== undefined) {
      return { status: "forbidden" };
    }
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, input);
    const organizationId = tenant.organization.id;
    const trigger = await this.database.findOrganizationTrigger(organizationId, input.triggerId);
    if (trigger?.enabled !== true) return { status: "trigger_not_found" };
    if (this.options.dispatchManualRun === undefined)
      return { status: "infrastructure_unavailable" };
    const viewer = this.runNowViewer(organizationId, account, tenant.membership.role);
    const eligibility = await this.eligibilityFor(trigger, viewer);
    if (eligibility?.eligible === false && eligibility.reason === "unverified_email") {
      return { status: "actor_forbidden", reason: "unverified_email" };
    }
    const name = await this.manualDispatchName(trigger);
    if (name === undefined) return { status: "trigger_not_found" };
    return this.options.dispatchManualRun({
      identity: await viewer.identity(),
      projectId: trigger.runtimeProjectId,
      input: {
        trigger: name,
        deliveryKey: input.deliveryKey,
        input: input.input === undefined ? "" : input.input,
      },
    });
  }

  /** The compiled name dispatch matches; the page name when the active configuration is unreadable. */
  private async manualDispatchName(trigger: OrganizationTriggerRecord) {
    const target = await readRunNowTarget(this.database, trigger);
    return target === undefined ? trigger.name : target.name;
  }

  private runNowViewer(
    organizationId: string,
    { account }: DashboardAccount,
    role: OrganizationRole,
  ): RunNowViewer {
    const { id, email } = account;
    const identity: ManualDispatchIdentity = {
      organizationId,
      actor: email.toLowerCase(),
      authenticatedBy: { kind: "browser-session", credentialId: id, boundActor: null },
      startedByUserId: id,
    };
    const asVerified = capabilitiesFor(role).manageResources
      ? {
          ...identity,
          authenticatedBy: { ...identity.authenticatedBy, scriptOperator: true },
        }
      : undefined;
    let verified: Promise<boolean> | undefined;
    const isVerified = () => (verified ??= this.hasVerifiedActorEmail(id, email));
    return {
      // A script asks for a verified address even on a Hub that sends no mail.
      identity: async () =>
        asVerified !== undefined && (await isVerified()) ? asVerified : identity,
      asVerified,
      emailAllowed: () =>
        this.options.verifiedActorEmailRequired === true ? isVerified() : Promise.resolve(true),
    };
  }

  private async eligibilityFor(
    trigger: OrganizationTriggerRecord,
    viewer: RunNowViewer,
  ): Promise<RunNowEligibility | null> {
    if (!(await viewer.emailAllowed())) return { eligible: false, reason: "unverified_email" };
    const target = await readRunNowTarget(this.database, trigger);
    const answer = runNowEligibility(target, await viewer.identity());
    if (answer?.eligible !== false || answer.reason !== "key_actor_required") return answer;
    if (viewer.asVerified === undefined) return answer;
    const verified = runNowEligibility(target, viewer.asVerified);
    return verified?.eligible === false && verified.reason === "key_actor_required"
      ? answer
      : { eligible: false, reason: "unverified_email" };
  }

  /** What dispatch would do for this viewer; null when the trigger is off, not manual, or this Hub could not tell. */
  private async runNowFor(
    trigger: OrganizationTriggerRecord,
    { enabled, manual }: { enabled: boolean; manual: boolean },
    viewer: RunNowViewer,
  ): Promise<RunNowEligibility | null> {
    if (!enabled || !manual) return null;
    try {
      return await this.eligibilityFor(trigger, viewer);
    } catch (error) {
      // One unreadable answer must not take the whole list down; the page then says it could not check.
      logger.warn(
        { operation: "trigger_run_now.eligibility", triggerId: trigger.id, err: error },
        "could not decide Run now eligibility",
      );
      return null;
    }
  }

  private async hasVerifiedActorEmail(userId: string, email: string): Promise<boolean> {
    const result = await this.options.databaseQuery?.query(
      'select email_verified from "user" where id = $1 and email = $2',
      [userId, email],
    );
    return result?.rows[0]?.email_verified === true;
  }

  private async runDetailForProject(
    {
      organizationId,
      projectId,
      runId,
    }: { organizationId: string; projectId: string; runId: string },
    forMember: boolean,
  ): Promise<RunDetailSnapshot | null> {
    const read = await readActivityExecutions(this.database, () =>
      this.database.findProjectActivityRun(projectId, runId),
    );
    if (read === undefined || read.activity.run.organizationId !== organizationId) return null;
    const { activity, executions } = read;
    const [timeline, progress, reply] = await Promise.all([
      this.timelinePage(organizationId, activity.run, { after: 0, forMember }),
      this.database.findRunProgressMessage(organizationId, runId),
      activity.receipt.provider === "linear"
        ? this.database.runReplies.find({ organizationId, runId })
        : undefined,
    ]);
    if (activity.run.payloadExpiredAt == null) {
      const current = await this.database.findTriggerRunForOrganization(organizationId, runId);
      if (current === undefined) return null;
      if (current.payloadExpiredAt != null)
        return this.runDetailForProject({ organizationId, projectId, runId }, forMember);
    }
    const detail = activityRunDetailView(activity, executions, { forMember });
    const passes = await describePasses(this.database, activity, detail, { forMember });
    return {
      ...detail,
      ...passes,
      steps: detail.steps.map((step) =>
        Object.assign(step, {
          timelineStepId: timelineStepId(
            passStepId(step.stepId, step.iteration ?? 1, step.attempt ?? 1),
          ),
        }),
      ),
      timeline,
      progressMessagesEnabled: this.progressMessagesEnabled,
      progressUnavailable: progress === undefined && timeline.expired,
      ...(reply === undefined ? {} : { reply: { state: reply.state, failure: reply.failure } }),
      progress: runProgressView(progress, activity.run),
      ...(await this.daemonWaitField(timeline.status, executions, runId)),
      ...(await this.concurrencyField(activity.run)),
      ...daemonChoiceField(executions),
    };
  }

  /** Which saved version the run used. History is for managers, so only they are told. */
  private async triggerVersionField(run: TriggerRunRecord, forMember: boolean) {
    if (forMember) return {};
    const triggerVersion = await this.database.triggerRevisions.forRun(
      run.organizationId,
      run.configurationRevisionId,
    );
    return triggerVersion === undefined ? {} : { triggerVersion };
  }

  /** Read from the version the run used, and only where the page would speak of its agents. */
  private async noAgentField(run: TriggerRunRecord, prompt: string | null) {
    if (prompt !== null) return {};
    const revision = await this.database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    if (revision === undefined) return {};
    try {
      const compiled = parseProjectConfiguration(revision).triggers.find(
        (trigger) => trigger.name === run.configuredTriggerName,
      );
      const agentless = compiled !== undefined && !compiled.steps.some(isAgentStep);
      return agentless ? { runsNoAgent: true as const } : {};
    } catch {
      // A version this build cannot read says nothing either way; the page keeps its usual words.
      return {};
    }
  }

  private async concurrencyField(run: TriggerRunRecord) {
    const concurrency = await readRunConcurrencyNote(this.database.concurrency, run);
    return concurrency === undefined ? {} : { concurrency };
  }

  async runEvents(
    request: Request,
    organizationSlug: string,
    runId: string,
    after: number,
  ): Promise<RunEventPage | null> {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const run = await this.database.findTriggerRunForOrganization(tenant.organization.id, runId);
    if (run === undefined) return null;
    const forMember = !capabilitiesFor(tenant.membership.role).manageResources;
    return this.timelinePage(tenant.organization.id, run, { after, forMember });
  }

  private async timelinePage(
    organizationId: string,
    run: TriggerRunRecord,
    { after, forMember }: { after: number; forMember: boolean },
  ): Promise<RunEventPage> {
    const settings = this.options.runProgress ?? {
      runTimelineEnabled: false,
      runStreamEnabled: false,
      retentionDays: 30,
      progressMessagesEnabled: false,
    };
    const retentionDays = settings.retentionDays;
    const cutoff = retentionCutoff((this.options.now ?? (() => new Date()))(), retentionDays);
    let state = await this.database.readRunTimelineState(organizationId, run.id);
    let expired = timelineExpired(run, state, cutoff);
    if (!expired && settings.runTimelineEnabled && shouldReconcileTimeline(run, state)) {
      await this.options.reconciler?.reconcileBeforeTerminal(organizationId, run.id);
      state = await this.database.readRunTimelineState(organizationId, run.id);
      expired = timelineExpired(run, state, cutoff);
    }
    const events = expired
      ? []
      : await this.database.listRunTimelineEvents(organizationId, run.id, {
          afterSeq: after,
          limit: 100,
        });
    if (!expired) {
      const current = await this.database.findTriggerRunForOrganization(organizationId, run.id);
      expired = current?.payloadExpiredAt != null;
    }
    return timelinePageView(run, settings, state, {
      events: visibleEvents(events, forMember),
      expired,
      retentionDays,
    });
  }

  private async activityForTrigger(trigger: OrganizationTriggerRecord) {
    const { legacyProjectId, legacyTriggerName } = await legacyRunScope(this.database, trigger.id);
    const [current, historical] = await Promise.all([
      this.database.listProjectActivityRuns(trigger.runtimeProjectId, 100),
      legacyProjectId === undefined
        ? Promise.resolve([])
        : this.database.listProjectActivityRuns(legacyProjectId, 100),
    ]);
    return [...current, ...historical]
      .filter(
        ({ run }) =>
          current.some((candidate) => candidate.run.id === run.id) ||
          run.configuredTriggerName === legacyTriggerName,
      )
      .map((entry) => activityRow(trigger, entry));
  }

  async droppedActivityPage(
    request: Request,
    organizationSlug: string,
    input: DroppedActivityFilters & { limit?: number | undefined; cursor?: string | undefined },
  ) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const organizationId = tenant.organization.id;
    const limit = Math.min(input.limit ?? DEFAULT_PAGE_SIZE, PAGE_SIZES[3]);
    const { provider, source, reason, range } = input;
    const receivedSince = this.activitySince(range);
    const scope = droppedActivityCursorScope(organizationId, limit, input);
    const requested = decodeActivityCursor(input.cursor, scope);
    const read = (position?: ActivityCursor) =>
      this.database.listDroppedEventPage(organizationId, {
        limit,
        ...(provider === undefined ? {} : { provider }),
        ...(source === undefined ? {} : { source }),
        ...(reason === undefined ? {} : { reason }),
        ...(receivedSince === undefined ? {} : { receivedSince }),
        ...(position === undefined
          ? {}
          : { position: { direction: position.direction, key: position.key } }),
      });
    let page = await read(requested);
    if (page.records.length === 0 && requested !== undefined) page = await read();
    return {
      events: page.records,
      ...activityPageCursors(page, { scope, requested, limit, rowCount: page.records.length }),
    };
  }

  private activitySince(range: ActivityFilters["range"]) {
    if (range === undefined) return undefined;
    return new Date(
      (this.options.now?.() ?? new Date()).getTime() - ACTIVITY_RANGE_DAYS[range] * DAY_MS,
    );
  }

  /** One newest-first page of every trigger's runs, with opaque cursors to the pages either side. */
  async activityPage(
    request: Request,
    organizationSlug: string,
    input: ActivityFilters & { limit?: number | undefined; cursor?: string | undefined },
  ) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const limit = Math.min(input.limit ?? DEFAULT_PAGE_SIZE, PAGE_SIZES[3]);
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    const [existing, deleted] = await Promise.all([store.list(), store.listDeleted()]);
    const triggers = [...existing, ...deleted];
    const scoped = await this.scopedTriggers(triggers, input.trigger);
    const scopes = scoped.flatMap(activityRunScopes);
    const { status, provider, range } = input;
    const createdSince = this.activitySince(range);
    const read = (position: ActivityCursor) =>
      this.database.listOrganizationActivityPage(tenant.organization.id, scopes, {
        limit,
        ...(status === undefined ? {} : { status }),
        ...(provider === undefined ? {} : { provider }),
        ...(createdSince === undefined ? {} : { createdSince }),
        ...(position === undefined
          ? {}
          : { position: { direction: position.direction, key: position.key } }),
      });
    const cursorScope = activityCursorScope(tenant.organization.id, limit, input);
    const requested = decodeActivityCursor(input.cursor, cursorScope);
    let page = await read(requested);
    // A page emptied by deletions would strand the reader without controls.
    if (page.records.length === 0 && requested !== undefined) page = await read(undefined);
    const rows = page.records.flatMap((entry) => {
      const owner = scoped.find(
        ({ trigger, legacyProjectId, legacyTriggerName }) =>
          trigger.runtimeProjectId === entry.run.projectId ||
          (legacyProjectId === entry.run.projectId &&
            legacyTriggerName === entry.run.configuredTriggerName),
      );
      return owner === undefined ? [] : [activityRow(owner.trigger, entry)];
    });
    return {
      organization: tenant.organization,
      activity: rows,
      triggers: [
        ...existing.map(({ id, name }) => ({ id, name })),
        ...deleted.map(({ id, name }) => ({ id, name: `${name} (deleted)` })),
      ],
      limit,
      ...activityPageCursors(page, { scope: cursorScope, requested, limit, rowCount: rows.length }),
    };
  }

  private scopedTriggers(triggers: readonly ActivityOwner[], triggerId?: string) {
    return Promise.all(
      triggers
        .filter(({ id }) => triggerId === undefined || id === triggerId)
        .map(async (trigger) => {
          const { legacyProjectId, legacyTriggerName } = await legacyRunScope(
            this.database,
            trigger.id,
          );
          return { trigger, legacyProjectId, legacyTriggerName };
        }),
    );
  }

  async slackPickerChoices(request: Request, organizationSlug: string, connectionId: string) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources)
      throw new ProjectCommandError("forbidden");
    const connection = await this.database.findSlackConnectionByIdForOrganization(
      tenant.organization.id,
      connectionId,
    );
    if (connection === undefined) return null;
    return this.slackPicker.choices(connection);
  }

  /** Across all the triggers given, so one confirmation can name one total. */
  async unstartedRunCount(
    request: Request,
    organizationSlug: string,
    triggerIds: readonly string[],
  ) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    const counts = await Promise.all(
      triggerIds.map((id) => this.database.concurrency.countUnstarted(tenant.organization.id, id)),
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  /** Any member may read what a trigger has used of its limits. */
  async limits(request: Request, organizationSlug: string, triggerId: string) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    const trigger = await this.database.findOrganizationTrigger(tenant.organization.id, triggerId);
    return trigger === undefined ? null : readTriggerLimits(this.database, trigger);
  }

  async resume(request: Request, organizationSlug: string, triggerId: string) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    const trigger = await this.database.findOrganizationTrigger(tenant.organization.id, triggerId);
    if (trigger !== undefined) {
      await resumeTrigger(this.database, trigger, account.account.id);
    }
  }

  async delete(request: Request, organizationSlug: string, triggerId: string) {
    const { tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    await new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    ).delete(triggerId);
  }

  async history(request: Request, organizationSlug: string, triggerId: string, before?: number) {
    const { store, trigger } = await this.managedTrigger(request, organizationSlug, triggerId);
    return readTriggerHistory(this.database, store, trigger, before);
  }

  async restore(
    request: Request,
    organizationSlug: string,
    input: { triggerId: string; version: number; activeRevisionId: string },
  ) {
    const { store, trigger, userId } = await this.managedTrigger(
      request,
      organizationSlug,
      input.triggerId,
    );
    return restoreTriggerRevision(this.database, store, trigger, { ...input, userId });
  }

  private async managedTrigger(request: Request, organizationSlug: string, triggerId: string) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    const trigger = await store.find(triggerId);
    if (trigger === undefined) throw new OrganizationTriggerNotFoundError();
    return { store, trigger, userId: account.account.id };
  }

  /** Turns on, turns off or deletes several triggers, answering for each. */
  async bulk(
    request: Request,
    organizationSlug: string,
    { action, ids }: { action: TriggerBulkAction; ids: readonly string[] },
  ) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    const store = new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    );
    return runTriggerBulkAction(store, { action, targets: { ids }, userId: account.account.id });
  }

  async save(
    request: Request,
    organizationSlug: string,
    input: { triggerId?: string; yaml: string },
  ) {
    const { account, tenant } = await resolveRouteTenant(this.auth, this.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    return new OrganizationTriggerStore(
      this.database,
      tenant.organization.id,
      this.agentValidator,
    ).save({
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      yaml: input.yaml,
      userId: account.account.id,
    });
  }
}

function connectionViews(connections: OrganizationConnectionUsage) {
  return [
    ...connections.slack.map(({ id, slug, teamName }) => ({
      id,
      slug,
      provider: "slack" as const,
      label: teamName,
    })),
    ...connections.discord.map(({ id, slug, guildName }) => ({
      id,
      slug,
      provider: "discord" as const,
      label: guildName,
    })),
    ...connections.github.map(({ id, slug, accountLogin }) => ({
      id,
      slug,
      provider: "github" as const,
      label: accountLogin,
    })),
    ...connections.linear.map(({ id, slug, linearOrganizationName }) => ({
      id,
      slug,
      provider: "linear" as const,
      label: linearOrganizationName,
    })),
  ];
}

function shouldReadStopDetails(detail: RunDetailSnapshot, canAuthorizeStop: boolean) {
  return (
    (canAuthorizeStop && detail.timeline.status === "running") || detail.run.status === "canceled"
  );
}

function runProgressView(
  progress: Awaited<ReturnType<Database["findRunProgressMessage"]>>,
  run: TriggerRunRecord,
) {
  return progress === undefined || run.payloadExpiredAt != null
    ? null
    : { state: progress.state, provider: progress.provider, failure: progress.failure };
}

function timelineExpired(run: TriggerRunRecord, state: RunTimelineState | undefined, cutoff: Date) {
  return isRunTimelineExpired(
    {
      completedAt: run.completedAt,
      expiredAt: state?.expiredAt ?? null,
      payloadExpiredAt: run.payloadExpiredAt,
    },
    cutoff,
  );
}

function shouldReconcileTimeline(run: TriggerRunRecord, state: RunTimelineState | undefined) {
  return run.outcome === "accepted" && run.status !== "running" && state?.sealedSeq == null;
}

function visibleEvents(
  events: Awaited<ReturnType<Database["listRunTimelineEvents"]>>,
  forMember: boolean,
) {
  return forMember
    ? events.map((event) => ({ ...event, data: memberTimelineData(event.kind, event.data) }))
    : events;
}

function timelinePageView(
  run: TriggerRunRecord,
  settings: NonNullable<TriggerDashboardOptions["runProgress"]>,
  state: RunTimelineState | undefined,
  {
    events,
    expired,
    retentionDays,
  }: {
    events: Awaited<ReturnType<Database["listRunTimelineEvents"]>>;
    expired: boolean;
    retentionDays: number;
  },
): RunEventPage {
  return {
    events: (expired ? [] : events).map(({ seq, kind, at, stepId, data }) => ({
      seq,
      kind,
      at: at.toISOString(),
      stepId,
      data,
    })),
    status: run.status,
    ...timelineSummary(state),
    // A rejected run, such as a skipped one, never gets a timeline: there is nothing to wait for.
    ...(run.outcome === "rejected" && state === undefined ? { sealedSeq: 0 } : {}),
    expired,
    timelineEnabled: settings.runTimelineEnabled,
    timelineUnavailable: !settings.runTimelineEnabled && state === undefined && events.length === 0,
    streamEnabled: settings.runStreamEnabled,
    retentionDays,
  };
}

function activityRunScopes({
  trigger,
  legacyProjectId,
  legacyTriggerName,
}: {
  trigger: ActivityOwner;
  legacyProjectId: string | undefined;
  legacyTriggerName: string | undefined;
}) {
  const runtime = { projectId: trigger.runtimeProjectId };
  if (legacyProjectId === undefined || legacyTriggerName === undefined) return [runtime];
  return [runtime, { projectId: legacyProjectId, triggerName: legacyTriggerName }];
}

function activityPageCursors(
  { older, newer }: { older: ActivityRunKey | null; newer: ActivityRunKey | null },
  {
    scope,
    requested,
    limit,
    rowCount,
  }: {
    scope: string;
    requested: ActivityCursor;
    limit: number;
    rowCount: number;
  },
) {
  // Only the newest page has a known rank after insertions ahead of a reverse cursor.
  const offset = requested?.offset ?? 0;
  const reverseOffset = offset === 0 ? null : offset;
  const startOffset = newer === null ? 0 : reverseOffset;
  const nextOffset = startOffset === null ? undefined : startOffset + rowCount;
  const previousOffset = startOffset === null ? undefined : Math.max(0, startOffset - limit);
  return {
    startOffset,
    nextCursor: older === null ? null : encodeActivityCursor("before", older, scope, nextOffset),
    previousCursor:
      newer === null ? null : encodeActivityCursor("after", newer, scope, previousOffset),
  };
}

/** Only an accepted run records when it ended. */
function completionTime(run: ProjectActivityRunListRecord["run"]): string | null {
  return "completedAt" in run ? (run.completedAt?.toISOString() ?? null) : null;
}

/** What the delivery says about who asked for the run. */
function originMarks({ source, deliveryId }: { source: string; deliveryId: string }) {
  return {
    ...(testOf(deliveryId) === undefined ? {} : { test: true as const }),
    ...(startedThroughApi(source, deliveryId) ? { viaApi: true as const } : {}),
  };
}

function activityRow(
  trigger: ActivityOwner,
  { run, receipt, webhookActor }: ProjectActivityRunListRecord,
) {
  return Object.assign(
    {
      id: run.id,
      triggerId: trigger.id,
      triggerName: trigger.name,
      provider: receipt.provider,
      source: receipt.source,
      repo: run.payloadExpiredAt == null ? receipt.repo : (run.payloadSummary?.repository ?? null),
      payloadExpiredAt: run.payloadExpiredAt?.toISOString() ?? null,
      status: run.status,
      ...listFlags(run),
      ...missedRun(run),
      ...originMarks(receipt),
      receivedAt: receipt.receivedAt.toISOString(),
      startedAt: run.createdAt.toISOString(),
      completedAt: completionTime(run),
    },
    run.payloadExpiredAt == null &&
      receipt.payloadExpiryState == null &&
      receipt.source === "webhook.received"
      ? {
          webhookSummary: summarizeTrigger(receipt.source, {
            actor: webhookActor,
            input: run.prompt,
            trigger: run.configuredTriggerName,
          }),
        }
      : {},
  );
}

/** Said in the list too, so the runs an outage lost can be picked out. */
function missedRun(run: ProjectActivityRunListRecord["run"]): { missed?: string } {
  const reason = "failureReason" in run ? run.failureReason : null;
  return reason !== null && isOfflineReason(reason) ? { missed: reason } : {};
}

/** A trigger that runs can belong to, whether or not it still exists. */
type ActivityOwner = DeletedOrganizationTriggerRecord;

interface TriggerViewInput {
  store: OrganizationTriggerStore;
  trigger: OrganizationTriggerRecord;
  lastTriggered:
    | {
        provider: string;
        source: string;
        status: string;
        queued?: true;
        skipped?: true;
        receivedAt: string;
      }
    | undefined;
  recentRuns: RecentRuns;
  canManage: boolean;
}

/** What a list row and a page header show for a trigger: derived from the configuration, never it. */
type TriggerAction =
  | { kind: "legacy" }
  | { kind: "script" }
  | { kind: "agent"; agent: string }
  | { kind: "advanced" };

/**
 * A reader who cannot manage the trigger gets `readable`, the steps view without authored text,
 * which labels anything shared through a YAML anchor generically. A manager's values come from the
 * draft.
 */
interface ExecutionSource {
  draft: TriggerFormValue | null;
  readable: TriggerStepsView | undefined;
}

function triggerTarget({ draft, readable }: ExecutionSource) {
  if (draft === null) return null;
  if (readable === undefined) {
    const daemon = [draft.daemon, ...(draft.fallbackDaemons ?? [])].join(", then ");
    return { daemon, cwd: draft.cwd };
  }
  return readable.status === "ready" ? { daemon: readable.daemon, cwd: readable.cwd } : null;
}

function firstStep({ draft, readable }: ExecutionSource) {
  if (draft === null) return undefined;
  if (readable === undefined) {
    const first = draft.steps[0];
    return first === undefined
      ? undefined
      : { script: first.action === "script", agent: first.agent };
  }
  const first = readable.status === "ready" ? readable.steps[0] : undefined;
  return first === undefined
    ? undefined
    : { script: first.kind === "script", agent: first.agent ?? undefined };
}

function triggerAction(source: ExecutionSource, format: string): TriggerAction {
  if (format === "legacy_multistep") return { kind: "legacy" };
  const first = firstStep(source);
  if (first?.script === true) return { kind: "script" };
  return first?.agent === undefined ? { kind: "advanced" } : { kind: "agent", agent: first.agent };
}

/**
 * The yaml and the editor draft hold the allowed callers, environment values, prompts and scripts,
 * so only people who can manage triggers receive them. Everyone else gets the derived summary
 * fields, which carry no caller names and no authored text.
 */
async function triggerView({
  store,
  trigger,
  lastTriggered,
  recentRuns,
  canManage,
}: TriggerViewInput) {
  const revision = await store.activeRevision(trigger);
  const event = triggerEvent(revision.yaml, lastTriggered?.source, canManage);
  const legacy = trigger.format === "legacy_multistep";
  const draft = legacy ? null : editableDraft(revision.yaml);
  // The draft projects the event from the resolved document, so only a manager may rely on it.
  // A trigger with several events is named by the one that last ran it.
  const oneEvent = singleEventDraft(draft);
  const formEvent = canManage ? (oneEvent?.event ?? event) : event;
  const source: ExecutionSource = {
    draft,
    readable: canManage ? undefined : triggerStepsView(revision.yaml, { detail: false }),
  };
  return {
    id: trigger.id,
    name: trigger.name,
    enabled: trigger.enabled,
    ...triggerRunFacts(trigger.format, revision.yaml),
    format: trigger.format,
    updatedAt: trigger.updatedAt.toISOString(),
    lastTriggered: lastTriggeredView(lastTriggered),
    recentRuns,
    event: formEvent,
    provider: triggerProvider(formEvent, lastTriggered?.provider),
    description:
      describeTriggerYaml(revision.yaml, {
        namedCallers: canManage,
        hideSharedEventKeys: !canManage,
      }) ?? null,
    eventSummary: eventSummaryView({
      draft: oneEvent,
      event: formEvent,
      yaml: revision.yaml,
      canManage,
    }),
    target: triggerTarget(source),
    concurrency: triggerConcurrency(revision.yaml, canManage),
    action: triggerAction(source, trigger.format),
    ...managerFields({ revision, draft, legacy, canManage }),
  };
}

/**
 * A member gets the event kind alone unless the detail's value is written out where it stands: a
 * value that is, or contains, a YAML anchor or alias may also be an environment value or a prompt.
 */
function eventSummaryView(options: {
  draft: TriggerFormValue | null;
  event: string;
  yaml: string;
  canManage: boolean;
}) {
  const { draft, event, yaml, canManage } = options;
  if (event === CONFIGURED_EVENT) return { kind: "Configured event" };
  if (canManage) return describeTriggerEvent(draft, event);
  const summary = describeTriggerEvent(draft?.event === event ? draft : null, event);
  if (summary.detail === undefined) return summary;
  const field = draft?.event === "schedule.tick" ? "recurrence" : "connection";
  const literal = literalPathReader(yaml)?.(["on", event, field]) === true;
  return literal ? summary : { kind: summary.kind };
}

function singleEventDraft(draft: TriggerFormValue | null): TriggerFormValue | null {
  return draft?.otherEvents === undefined ? draft : null;
}

function editableDraft(yaml: string): TriggerFormValue | null {
  const projection = projectTriggerForm(yaml);
  return projection.status === "editable" ? projection.value : null;
}

function lastTriggeredView(last: TriggerViewInput["lastTriggered"]) {
  if (last === undefined) return null;
  const { status, receivedAt, queued } = last;
  return { status, receivedAt, ...(queued === undefined ? {} : { queued }) };
}

function managerFields({
  revision,
  draft,
  legacy,
  canManage,
}: {
  revision: { yaml: string; sourceEvidence: unknown };
  draft: TriggerFormValue | null;
  legacy: boolean;
  canManage: boolean;
}) {
  if (!canManage) return { blockers: [] };
  const blockers = legacy
    ? stringArray(record(revision.sourceEvidence)?.["conversionBlockers"])
    : [];
  return { blockers, yaml: revision.yaml, draft };
}

/** Only a member is told the event is configured; a manager can read the document itself. */
function triggerEvent(yaml: string, fallback: string | undefined, canManage: boolean): string {
  const declared = declaredTriggerEvent(yaml);
  if (declared !== undefined) return declared;
  return !canManage && declaresReusedEvent(yaml) ? CONFIGURED_EVENT : (fallback ?? "manual.run");
}

function triggerProvider(
  event: string,
  fallback: string | undefined,
):
  | "github"
  | "discord"
  | "slack"
  | "linear"
  | "manual"
  | "schedule"
  | "github_notification"
  | "configured" {
  if (event === "github.notification") return "github_notification";
  if (event === CONFIGURED_EVENT) return "configured";
  const provider = event.split(".")[0] ?? fallback;
  if (
    provider === "schedule" ||
    provider === "github" ||
    provider === "discord" ||
    provider === "slack" ||
    provider === "linear"
  ) {
    return provider;
  }
  return "manual";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function timelineSummary(state: RunTimelineState | undefined) {
  return {
    sealedSeq: state?.sealedSeq ?? null,
    stepRowsOmitted: state?.stepRowsOmitted ?? 0,
    origin: state?.origin ?? null,
    droppedCount: state?.droppedCount ?? 0,
  };
}

/** The last execution in step order that was placed on one of several daemons. */
function daemonChoiceField(
  executions: readonly ({ launchIntent: LaunchMachineIntent | null } | undefined)[],
): Pick<RunDetailSnapshot, "daemonChoice"> {
  const intent = executions.findLast(
    (execution) => execution?.launchIntent?.daemonPlacement !== undefined,
  )?.launchIntent;
  if (intent?.daemonPlacement === undefined) return {};
  return {
    daemonChoice: { daemon: intent.environment.authoredSlug, ...intent.daemonPlacement },
  };
}
