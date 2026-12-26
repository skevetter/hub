import { isSkippedRun } from "../triggers/run-queue.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { JsonPrimitive } from "../config/schema.js";
import { isScriptStep, type CompiledTrigger } from "../config/compiler.js";
import {
  parseProjectConfiguration,
  triggerDocumentName,
  type CompiledProjectConfiguration,
} from "../configuration/store.js";
import { rerunDeliveryId, testOf } from "../reruns/delivery.js";
import type { RerunRefusal } from "./refusal.js";
import type {
  AcceptedTriggerRunRecord,
  Database,
  DurableProviderEvent,
  OrganizationTriggerRecord,
  TriggerRunRecord,
} from "../db/types.js";
import type { AcceptedTriggerProviderMatch } from "../triggers/index.js";
import {
  parseInvocationInputs,
  type InvocationInputs,
  formatInvocationRejection,
} from "../triggers/invocation.js";
import {
  authorizeManualIdentity,
  ManualRunRejected,
  type ManualRunIdentity,
} from "../triggers/manual/provider.js";

/** Who is asking. A person is named by user id; an API key has none. */
export interface RerunActor {
  organizationId: string;
  userId?: string;
  /** Owners, admins and API keys that may dispatch runs. */
  manager: boolean;
  /** How a manual trigger's audience sees the caller, given the actor of the original event. */
  manualIdentity(originalActor: string | undefined): Promise<ManualRunIdentity | undefined>;
  /** A key restricted to some triggers does not learn that other runs exist. */
  canRead(triggerName: string): boolean;
}

export type RerunCheck =
  | { status: "ready"; triggerName: string; repliesAgain: boolean }
  | { status: "refused"; reason: RerunRefusal; triggerId?: string }
  | { status: "run_not_found" };

export type RerunResult =
  /** `skipped` says why, when the new run was recorded and never started. */
  { status: "rerun"; runId: string; skipped?: string } | Exclude<RerunCheck, { status: "ready" }>;

export interface RunReruns {
  check(actor: RerunActor, runId: string): Promise<RerunCheck>;
  rerun(actor: RerunActor, runId: string, requestKey: string): Promise<RerunResult>;
  /** Set when the run is of a manual script trigger which does not let this actor start it. */
  scriptBlock(actor: RerunActor, runId: string): Promise<ScriptBlock | undefined>;
}

interface ScriptBlock {
  triggerId: string;
  /** The actors the trigger names, as it is now. */
  allowed: readonly string[];
}

export interface RunRerunOptions {
  database: Database;
  accept(
    event: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    configurationRevisionId: string,
  ): Promise<void>;
}

/** Null without a database; the engine is what admits the new run. */
export function createEngineReruns(
  database: Database | null,
  engine: { acceptDecidedRun: RunRerunOptions["accept"] },
): RunReruns | null {
  return database === null
    ? null
    : createRunReruns({ database, accept: (...run) => engine.acceptDecidedRun(...run) });
}

interface RerunPlan {
  run: AcceptedTriggerRunRecord;
  trigger: OrganizationTriggerRecord;
  configuration: CompiledProjectConfiguration;
  compiled: CompiledTrigger;
  revisionId: string;
  inputs: InvocationInputs;
}

type Refused = Extract<RerunCheck, { status: "refused" }>;

export function createRunReruns(options: RunRerunOptions): RunReruns {
  const { database } = options;
  async function readRun(actor: RerunActor, runId: string) {
    const run = await database.findTriggerRunForOrganization(actor.organizationId, runId);
    return run === undefined || !actor.canRead(run.configuredTriggerName) ? undefined : run;
  }

  return {
    async check(actor, runId) {
      const run = await readRun(actor, runId);
      if (run === undefined) return { status: "run_not_found" };
      const plan = await planRerun(database, actor, run);
      if ("status" in plan) return plan;
      return {
        status: "ready",
        triggerName: plan.trigger.name,
        repliesAgain: repliesAgain(plan.compiled),
      };
    },

    async scriptBlock(actor, runId) {
      const run = await readRun(actor, runId);
      if (run === undefined || run.outcome === "rejected") return undefined;
      const current = await currentTrigger(database, actor.organizationId, run);
      if (current === undefined) return undefined;
      const { trigger, compiled } = current;
      const manualScript = compiled.on === "manual.run" && compiled.steps.some(isScriptStep);
      if (!manualScript || (await mayRerun(actor, run, compiled))) return undefined;
      return { triggerId: trigger.id, allowed: compiled.filters?.from_users ?? [] };
    },

    async rerun(actor, runId, requestKey) {
      const run = await readRun(actor, runId);
      if (run === undefined) return { status: "run_not_found" };
      const deliveryId = rerunDeliveryId(
        run.id,
        createHash("sha256").update(requestKey).digest("base64url"),
      );
      const plan = await planRerun(database, actor, run);
      // A retried request gets its first answer, whatever has happened to the trigger since.
      const earlier = await findRerun(database, actor.organizationId, run.id, deliveryId);
      if (earlier !== undefined) return rerunAs(earlier);
      if ("status" in plan) return plan;
      const started = await startRerun(options, actor, plan, deliveryId);
      return started === undefined
        ? { status: "refused", reason: "payload_expired" }
        : rerunAs(started);
    },
  };
}

function rerunAs(run: TriggerRunRecord): RerunResult {
  return {
    status: "rerun",
    runId: run.id,
    ...(run.outcome === "rejected" && isSkippedRun(run)
      ? { skipped: formatInvocationRejection(run.rejection) }
      : {}),
  };
}

async function startRerun(
  options: RunRerunOptions,
  actor: RerunActor,
  { run, configuration, compiled, revisionId, inputs }: RerunPlan,
  deliveryId: string,
) {
  const { database } = options;
  const event = await database.reruns.persistReceipt({
    organizationId: actor.organizationId,
    originalReceiptId: run.providerEventReceiptId,
    deliveryId,
    projectId: run.projectId,
    configurationRevisionId: revisionId,
    ...(actor.userId === undefined ? {} : { startedByUserId: actor.userId }),
  });
  if (event === undefined) return undefined;
  await options.accept(
    event,
    {
      triggerName: compiled.name,
      conversation: run.conversation,
      invocation: { status: "accepted", prompt: run.prompt, inputs },
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      hubConfig: configuration,
    },
    event.configurationRevisionId,
  );
  return database.findTriggerRunForReceipt(
    actor.organizationId,
    run.projectId,
    event.providerEventReceiptId,
    compiled.name,
  );
}

async function findRerun(
  database: Database,
  organizationId: string,
  runId: string,
  deliveryId: string,
): Promise<TriggerRunRecord | undefined> {
  const receipt = await database.findProviderEventReplayMetadata(organizationId, { deliveryId });
  if (receipt === undefined) return undefined;
  const reruns = await database.reruns.list(organizationId, runId);
  for (const { runId: candidate } of reruns) {
    const run = await database.findTriggerRunForOrganization(organizationId, candidate);
    if (run?.providerEventReceiptId === receipt.id) return run;
  }
  return undefined;
}

async function planRerun(
  database: Database,
  actor: RerunActor,
  run: TriggerRunRecord,
): Promise<RerunPlan | Refused> {
  if (run.outcome === "rejected") return refused("run_rejected");
  if (run.status === "running") return refused("run_active");
  if (await payloadGone(database, run)) return refused("payload_expired");
  if (await wasTest(database, run)) return refused("test_run");
  const current = await currentTrigger(database, actor.organizationId, run);
  if (current === undefined) return refused("trigger_missing");
  const { trigger, configuration, compiled, revisionId } = current;
  if (!(await mayRerun(actor, run, compiled))) return refused("not_allowed");
  if (!trigger.enabled) return { ...refused("trigger_disabled"), triggerId: trigger.id };
  const inputs = carriedInputs(compiled, run.inputs);
  if (inputs === undefined) return refused("inputs_changed");
  return { run, trigger, configuration, compiled, revisionId, inputs };
}

function refused(reason: RerunRefusal): Refused {
  return { status: "refused", reason };
}

async function payloadGone(database: Database, run: AcceptedTriggerRunRecord): Promise<boolean> {
  if (run.payloadExpiredAt != null || run.payloadExpiryState != null) return true;
  const receipt = await database.findProviderEventReplayMetadata(run.organizationId, {
    id: run.providerEventReceiptId,
  });
  return receipt === undefined || receipt.payloadExpiryState != null;
}

/** Running a test again would lose what made it one, and post to the source. */
async function wasTest(database: Database, run: AcceptedTriggerRunRecord): Promise<boolean> {
  const receipt = await database.findProviderEventReceiptById(
    run.providerEventReceiptId,
    "metadata",
  );
  return receipt !== undefined && testOf(receipt.deliveryId) !== undefined;
}

/** The trigger that started the run, as it is now, listening for the same event. */
async function currentTrigger(
  database: Database,
  organizationId: string,
  run: AcceptedTriggerRunRecord,
) {
  const triggers = await database.listOrganizationTriggers(organizationId);
  const trigger = triggers.find((candidate) => candidate.runtimeProjectId === run.projectId);
  if (trigger === undefined) return undefined;
  const [then, now] = await Promise.all([
    database.findProjectConfigurationRevision(run.projectId, run.configurationRevisionId),
    database.findActiveProjectConfiguration(run.projectId),
  ]);
  if (then === undefined || now === undefined) return undefined;
  const formerName = triggerDocumentName(then);
  if (formerName !== undefined && formerName !== trigger.name) return undefined;
  const former = parseProjectConfiguration(then).triggers.find(
    (candidate) => candidate.name === run.configuredTriggerName,
  );
  const configuration = parseProjectConfiguration(now);
  const listening = configuration.triggers.filter((candidate) => candidate.on === former?.on);
  const compiled =
    listening.find((candidate) => candidate.name === run.configuredTriggerName) ??
    (listening.length === 1 ? listening[0] : undefined);
  return compiled === undefined
    ? undefined
    : { trigger, configuration, compiled, revisionId: now.id };
}

async function mayRerun(
  actor: RerunActor,
  run: AcceptedTriggerRunRecord,
  compiled: CompiledTrigger,
): Promise<boolean> {
  const own = actor.userId !== undefined && actor.userId === run.startedByUserId;
  if (compiled.on !== "manual.run") return actor.manager || own;
  // A script runs on the daemon host: whoever asks must be allowed to start it, manager or not.
  if (compiled.steps.some(isScriptStep)) return mayStart(actor, run, compiled);
  // Otherwise a person who manages the organization's triggers, or started the run, needs no
  // audience check.
  if (actor.userId !== undefined && (actor.manager || own)) return true;
  return mayStart(actor, run, compiled, actor.manager);
}

/** Whether the trigger's own rules let this actor start it. */
async function mayStart(
  actor: RerunActor,
  run: AcceptedTriggerRunRecord,
  compiled: CompiledTrigger,
  unidentified = false,
): Promise<boolean> {
  const identity = await actor.manualIdentity(originalActor(run.triggerContext));
  if (identity === undefined) return unidentified;
  try {
    authorizeManualIdentity(compiled, identity);
    return true;
  } catch (error) {
    if (error instanceof ManualRunRejected) return false;
    throw error;
  }
}

const ManualContextSchema = z.object({
  event: z.object({ manual: z.object({ actor: z.string() }) }),
});

function originalActor(context: unknown): string | undefined {
  return ManualContextSchema.safeParse(context).data?.event.manual.actor;
}

/**
 * The run's own input values, checked against what the trigger declares now. Undefined when the
 * new declarations cannot take them.
 */
function carriedInputs(compiled: CompiledTrigger, inputs: unknown): InvocationInputs | undefined {
  const original = parseInvocationInputs(inputs ?? {});
  const carried: Record<string, JsonPrimitive> = {};
  for (const [name, declared] of Object.entries(compiled.inputs)) {
    const value = original[name] ?? declared.default ?? undefined;
    if (value === undefined) {
      if (declared.required) return undefined;
    } else if (fits(value, declared)) {
      carried[name] = value;
    } else {
      return undefined;
    }
  }
  return carried;
}

function fits(value: JsonPrimitive, declared: CompiledTrigger["inputs"][string]): boolean {
  return typeof value === declared.type && (declared.choices?.includes(value) ?? true);
}

function repliesAgain(compiled: CompiledTrigger): boolean {
  if (compiled.on === "manual.run" || compiled.on.startsWith("schedule.")) return false;
  return (
    compiled.replyMessage === true ||
    compiled.steps.some((step) => "allowOutputs" in step && step.allowOutputs.length > 0)
  );
}
