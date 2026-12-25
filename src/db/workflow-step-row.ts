import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { QueryRow } from "./runtime/index.js";
import type { WorkflowDeadlineKind, WorkflowStepRunRecord } from "./types.js";

export interface WorkflowStepRunRow extends QueryRow {
  payload_summary?: WorkflowStepRunRecord["payloadSummary"];
  payload_hidden?: boolean;
  id: string;
  trigger_run_id: string;
  step_id: string;
  ordinal: number;
  iteration: number;
  attempt: number;
  repeat_decided: boolean;
  status: WorkflowStepRunRecord["status"];
  agent_execution_id: string | null;
  output: unknown;
  failure_reason: string | null;
  deadline_kind: WorkflowDeadlineKind | null;
  deadline_at: Date | null;
  idle_deadline_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  dispatch_intent: LaunchMachineIntent | null;
}

export function toWorkflowStepRunRecord(row: WorkflowStepRunRow): WorkflowStepRunRecord {
  return {
    payloadSummary: row.payload_summary ?? null,
    id: row.id,
    triggerRunId: row.trigger_run_id,
    stepId: row.step_id,
    ordinal: row.ordinal,
    iteration: row.iteration,
    attempt: row.attempt,
    repeatDecided: row.repeat_decided,
    status: row.status,
    agentExecutionId: row.agent_execution_id,
    output: row.payload_hidden ? null : row.output,
    failureReason: row.payload_hidden
      ? (row.payload_summary?.failureCode ?? null)
      : row.failure_reason,
    deadlineKind: row.deadline_kind,
    deadlineAt: row.deadline_at,
    idleDeadlineAt: row.idle_deadline_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    dispatchIntent: row.payload_hidden ? null : row.dispatch_intent,
  };
}
