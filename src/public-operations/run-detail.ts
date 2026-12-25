import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import type { AgentExecutionRecord } from "../db/types.js";

type Step = ActivityRunDetail["steps"][number];
type ExecutionResult = Pick<AgentExecutionRecord, "result">;

/** What the run's agents reported, and in words why each empty field is empty. */
export function explainedRunDetail(
  detail: ActivityRunDetail,
  executions: readonly (ExecutionResult | undefined)[],
  { history = false }: { history?: boolean } = {},
) {
  const expiredAt = detail.run.payloadExpiredAt ?? null;
  const notes: string[] = [];
  const note = (field: string, reason: string | undefined) => {
    if (reason !== undefined) notes.push(`${field}: ${reason}`);
  };
  note("prompt", emptyPromptReason(detail.run, expiredAt));
  const stepView = (step: Step, index: number) => {
    const reply = agentReply(step, executions[index]);
    const usage = step.usage ?? null;
    const pass = index < detail.steps.length ? "" : earlierLabel(step);
    const field = `steps.${step.stepId}${pass}`;
    note(`${field}.agentReply`, emptyReplyReason(step, reply, expiredAt));
    note(`${field}.usage`, emptyUsageReason(step));
    if (step.outputExpired === true)
      note(`${field}.output`, `removed by retention at ${expiredAt}`);
    return {
      id: step.stepId,
      ordinal: step.ordinal,
      iteration: step.iteration ?? 1,
      attempt: step.attempt ?? 1,
      status: step.status,
      startedAt: step.startedAt,
      completedAt: step.completedAt,
      output: step.output,
      outputExpired: step.outputExpired ?? false,
      failureReason: step.failureReason,
      agentReply: reply,
      usage,
    };
  };
  const earlier = detail.earlierSteps ?? [];
  const steps = [
    ...(history ? earlier.map((step, index) => stepView(step, detail.steps.length + index)) : []),
    ...detail.steps.map(stepView),
  ];
  // Every pass was paid for, whether or not it is listed.
  const costs = [...detail.steps, ...earlier].flatMap((step) => step.usage?.costUsd ?? []);
  const costUsd = costs.length === 0 ? null : costs.reduce((total, cost) => total + cost, 0);
  if (costUsd === null) note("costUsd", "no agent step of this run reported a cost");
  return { steps, costUsd, notes };
}

/** Tells an earlier row of a step apart from the current one in a note. */
function earlierLabel({ iteration = 1, attempt = 1 }: Step): string {
  return attempt > 1 ? `[pass ${iteration}, attempt ${attempt}]` : `[pass ${iteration}]`;
}

function agentReply(step: Step, execution: ExecutionResult | undefined): string | null {
  if (!step.isAgent || step.outputExpired === true) return null;
  return (
    textField(step.output, "report") ??
    (step.completion === "inferred_from_turn_end" ? textField(step.output, "output") : null) ??
    textField(execution?.result, "report")
  );
}

function textField(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null || !(key in value)) return null;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : null;
}

function emptyPromptReason(
  run: ActivityRunDetail["run"],
  expiredAt: string | null,
): string | undefined {
  if (run.prompt !== null) return undefined;
  if (expiredAt !== null) return `removed by retention at ${expiredAt}`;
  if (run.source === "webhook.received") return "not shown for webhook events";
  return "Hub holds no message text for this run. The agent's instructions are in the trigger's YAML";
}

function emptyReplyReason(
  step: Step,
  reply: string | null,
  expiredAt: string | null,
): string | undefined {
  if (reply !== null) return undefined;
  if (expiredAt !== null) return `removed by retention at ${expiredAt}`;
  if (step.status === "pending" || step.status === "skipped") return `the step is ${step.status}`;
  if (!step.isAgent) return "not an agent step";
  if (step.status === "running") return "kept when the step ends";
  return "Hub kept nothing the agent said: it wrote no text before the step ended, or Hub restarted or predates this record";
}

function emptyUsageReason(step: Step): string | undefined {
  if (!step.isAgent) return undefined;
  if (step.usage === undefined) return "the agent reported no usage";
  return step.usage.costUsd === null ? "the provider reported no cost" : undefined;
}
