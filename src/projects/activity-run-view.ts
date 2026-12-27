import { readDaemonWaitMark } from "../daemons/capacity-mark.js";
import { readOfflineMark } from "../daemons/offline-mark.js";
import {
  payloadCompletion,
  type RunPayloadSummary,
  type StepPayloadSummary,
} from "../run-payload-retention/summary.js";
import type {
  AgentExecutionRecord,
  Database,
  ProjectActivityRunRecord,
  ProviderEventReceiptRecord,
  TriggerRunRecord,
  WorkflowStepRunRecord,
} from "../db/types.js";
import { rerunOf, startedThroughApi, testOf } from "../reruns/delivery.js";
import { listFlags } from "../triggers/run-queue.js";
import { formatInvocationRejection } from "../triggers/invocation.js";
import {
  decodeEntitlementDenialFailureReason,
  entitlementDenialSummary,
} from "../entitlements/denial.js";
import type { FailureExplanation } from "../run-timeline/explain.js";
import { modelCallExplanation } from "../run-timeline/model-call-failure.js";
import { memberFailureText, memberStepOutput } from "../run-timeline/member-redaction.js";
import { isScriptStepRun } from "../workflows/script-output.js";
import { executionLinkPath } from "../agent-executions/link.js";
import type { UsageFigures } from "../usage/format.js";
import { summarizeTrigger, type TriggerSummary } from "./activity-summary.js";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface ActivityRunDetail {
  run: {
    id: string;
    provider: ProviderEventReceiptRecord["provider"];
    source: string;
    repo: string | null;
    receivedAt: string;
    configuredTriggerName: string;
    prompt: string | null;
    payloadExpiredAt?: string | null;
    payloadSummary?: RunPayloadSummary | null;
    createdAt: string;
    completedAt: string | null;
    outcome: TriggerRunRecord["outcome"];
    status: TriggerRunRecord["status"];
    /** Waiting for the trigger's concurrency limit to make room. */
    queued?: true;
    skipped?: true;
    failureReason: string | null;
    /** The reason in plain words, on the run page only. */
    failure?: FailureExplanation;
    webhookSummary?: TriggerSummary;
    /** The run whose event this one ran again. */
    rerunOf?: string;
    /** Set for a test run; `held` when Hub recorded its replies instead of sending them. */
    test?: { held: boolean };
    /** Set for a manual run asked for with an API key or a CLI login. */
    viaApi?: true;
  };
  steps: {
    id: string;
    stepId: string;
    ordinal: number;
    /** The pass of a repeated range this row belongs to; 1 for every other step. */
    iteration?: number;
    /** Which try of the step this row is; above 1 only for a step with `retry`. */
    attempt?: number;
    status: WorkflowStepRunRecord["status"];
    startedAt: string | null;
    output: JsonValue;
    payloadSummary?: StepPayloadSummary | null;
    outputExpired?: boolean;
    failureReason: string | null;
    failure?: FailureExplanation;
    completedAt: string | null;
    isAgent: boolean;
    completion: "explicit_finish" | "inferred_from_turn_end" | null;
    /** What the step's agent reported using; absent for a step with no agent or no report. */
    usage?: UsageFigures;
    /** Opens the step's agent; absent until the daemon has named one. */
    openPath?: string;
  }[];
  /** The rows of earlier passes and attempts, oldest first. */
  earlierSteps?: ActivityRunDetail["steps"];
}

export async function readActivityExecutions(
  database: Database,
  read: () => Promise<ProjectActivityRunRecord | undefined>,
) {
  const activity = await read();
  if (activity === undefined) return undefined;
  const executions = await executionsForActivity(database, activity);
  if (activity.run.payloadExpiredAt == null) {
    const [current, receipt] = await Promise.all([
      database.findTriggerRunForOrganization(activity.run.organizationId, activity.run.id),
      database.findProviderEventReplayMetadata(activity.run.organizationId, {
        id: activity.receipt.id,
      }),
    ]);
    if (current === undefined) return undefined;
    if (
      current.payloadExpiredAt != null ||
      (activity.receipt.payloadExpiryState == null && receipt?.payloadExpiryState != null)
    ) {
      const expired = await read();
      if (expired === undefined) return undefined;
      return { activity: expired, executions: await executionsForActivity(database, expired) };
    }
  }
  return { activity, executions };
}

function executionsForActivity(database: Database, activity: ProjectActivityRunRecord) {
  // The current rows first, so an index into `steps` is an index into these.
  return Promise.all(
    [...activity.steps, ...(activity.earlierPasses ?? [])].map(async (step) =>
      step.agentExecutionId === null
        ? undefined
        : database.findAgentExecutionById(step.agentExecutionId),
    ),
  );
}

/**
 * `forMember` is for a reader who cannot manage triggers: script output and every failure text
 * are replaced by values that carry no authored text, while an agent's output stays.
 */
export function activityRunDetailView(
  activity: ProjectActivityRunRecord,
  executions: (AgentExecutionRecord | undefined)[],
  { forMember = false }: { forMember?: boolean } = {},
): ActivityRunDetail {
  const { run, receipt, steps } = activity;
  const expired = run.payloadExpiredAt != null;
  return {
    run: {
      id: run.id,
      provider: receipt.provider,
      source: receipt.source,
      ...detailRunPayload(run, receipt, expired),
      receivedAt: receipt.receivedAt.toISOString(),
      configuredTriggerName: run.configuredTriggerName,
      ...rerunOrigin(activity.receipt.deliveryId),
      ...testMark(activity.receipt.deliveryId),
      ...(startedThroughApi(receipt.source, receipt.deliveryId) ? { viaApi: true as const } : {}),
      createdAt: run.createdAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
      outcome: run.outcome,
      status: run.status,
      ...listFlags(run),
      ...runFailureView(run, forMember),
    },
    steps: steps.map((step, index) =>
      activityStepDetailView(step, executions[index], { expired, forMember }),
    ),
    ...(activity.earlierPasses === undefined
      ? {}
      : {
          earlierSteps: activity.earlierPasses.map((step, index) =>
            activityStepDetailView(step, executions[steps.length + index], { expired, forMember }),
          ),
        }),
  };
}

function runFailureView(run: TriggerRunRecord, forMember: boolean) {
  if (run.outcome === "rejected")
    return { failureReason: formatInvocationRejection(run.rejection) };
  const reason = run.failureReason;
  const failure = modelCallExplanation(reason);
  if (failure !== undefined) return { failureReason: reason, failure };
  return { failureReason: forMember ? memberFailureText(reason) : displayFailureReason(reason) };
}

function activityStepDetailView(
  step: WorkflowStepRunRecord,
  execution: AgentExecutionRecord | undefined,
  { expired, forMember }: { expired: boolean; forMember: boolean },
): ActivityRunDetail["steps"][number] {
  const failure = expired ? undefined : modelCallExplanation(step.failureReason);
  return {
    id: step.id,
    stepId: step.stepId,
    ordinal: step.ordinal,
    iteration: step.iteration,
    attempt: step.attempt,
    status: step.status,
    startedAt: isoOrNull(step.startedAt),
    completedAt: isoOrNull(step.completedAt),
    output: expired ? null : stepOutput(step, forMember),
    payloadSummary: expired ? (step.payloadSummary ?? null) : null,
    outputExpired: expired && (step.payloadSummary?.hadOutput ?? step.startedAt !== null),
    failureReason:
      failure === undefined ? stepFailureReason(step, { expired, forMember }) : step.failureReason,
    ...(failure === undefined ? {} : { failure }),
    isAgent: step.agentExecutionId !== null,
    completion: executionCompletion(execution, expired),
    ...usageFigures(execution),
    ...agentOpenPath(execution),
  };
}

function agentOpenPath(execution: AgentExecutionRecord | undefined): { openPath?: string } {
  if (!execution?.daemonId || !execution.daemonAgentId?.trim()) return {};
  return { openPath: executionLinkPath(execution.id) };
}

function detailRunPayload(
  run: TriggerRunRecord,
  receipt: ProviderEventReceiptRecord,
  expired: boolean,
) {
  const receiptHidden = expired || receipt.payloadExpiryState != null;
  return {
    ...webhookSummaryView(receipt, receiptHidden),
    ...runPayloadMetadata(run, receipt, expired),
    prompt: detailPrompt(run.prompt, receipt.source, receiptHidden),
  };
}

function webhookSummaryView(receipt: ProviderEventReceiptRecord, receiptHidden: boolean) {
  return !receiptHidden && receipt.source === "webhook.received"
    ? { webhookSummary: summarizeTrigger(receipt.source, receipt.payload) }
    : {};
}

function runPayloadMetadata(
  run: TriggerRunRecord,
  receipt: ProviderEventReceiptRecord,
  expired: boolean,
) {
  return {
    repo: expired ? (run.payloadSummary?.repository ?? null) : receipt.repo,
    payloadExpiredAt: isoOrNull(run.payloadExpiredAt),
    payloadSummary: run.payloadSummary ?? null,
  };
}

function detailPrompt(prompt: string, source: string, receiptHidden: boolean): string | null {
  if (receiptHidden || source === "webhook.received" || prompt === "") return null;
  return prompt;
}

function stepOutput(step: WorkflowStepRunRecord, forMember: boolean): JsonValue {
  // Hub's note of what the step is waiting for is not something the step produced.
  if (readDaemonWaitMark(step.output) !== undefined) return null;
  if (readOfflineMark(step.output) !== undefined) return null;
  return forMember && isScriptStepRun(step)
    ? jsonValue(memberStepOutput(step.output))
    : jsonValue(step.output);
}

function stepFailureReason(
  step: WorkflowStepRunRecord,
  { expired, forMember }: { expired: boolean; forMember: boolean },
) {
  if (expired) return step.payloadSummary?.failureCode ?? null;
  return forMember
    ? memberFailureText(step.failureReason, step.status)
    : displayFailureReason(step.failureReason);
}

function isoOrNull(value: Date | null | undefined): string | null {
  return value?.toISOString() ?? null;
}

/** Counts only: the meter's bookkeeping stays in the database. Retention does not expire these. */
function usageFigures(execution: AgentExecutionRecord | undefined): { usage?: UsageFigures } {
  const usage = execution?.usage;
  if (usage == null) return {};
  const { inputTokens, cachedInputTokens, outputTokens, costUsd } = usage;
  return { usage: { inputTokens, cachedInputTokens, outputTokens, costUsd } };
}

function executionCompletion(execution: AgentExecutionRecord | undefined, expired: boolean) {
  if (execution === undefined) return null;
  return expired ? (execution.payloadCompletion ?? null) : payloadCompletion(execution);
}

function displayFailureReason(reason: string | null): string | null {
  const denial = decodeEntitlementDenialFailureReason(reason);
  return denial === undefined ? reason : entitlementDenialSummary(denial);
}

function jsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, jsonValue(child)]));
  return null;
}

function testMark(deliveryId: string): { test?: { held: boolean } } {
  const test = testOf(deliveryId);
  return test === undefined ? {} : { test: { held: test.held } };
}

function rerunOrigin(deliveryId: string): { rerunOf?: string } {
  const original = rerunOf(deliveryId);
  return original === undefined ? {} : { rerunOf: original };
}
