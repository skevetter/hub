import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import { toWorkflowStepRunRecord, type WorkflowStepRunRow } from "../db/workflow-step-row.js";
import type { WorkflowStepRunRecord } from "../db/types.js";

export interface LoopPass {
  triggerRunId: string;
  /** The ordinals of the range, both ends included. */
  fromOrdinal: number;
  toOrdinal: number;
  /** The pass which just finished. */
  iteration: number;
}

export interface RepeatStore {
  /**
   * Adds a pending row for each step of the range, one pass on. False when it did not: another
   * worker already had, the run has ended, or the finished pass is not finished.
   */
  startPass(pass: LoopPass): Promise<boolean>;
  markDecided(stepRunId: string): Promise<void>;
  /** Every row of a run, earlier passes included, oldest pass first. */
  history(triggerRunId: string): Promise<WorkflowStepRunRecord[]>;
}

interface PassRow extends QueryRow {
  status: WorkflowStepRunRecord["status"];
}

export class RepeatRepository implements RepeatStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async startPass(pass: LoopPass): Promise<boolean> {
    const { triggerRunId, fromOrdinal, toOrdinal, iteration } = pass;
    const range = [triggerRunId, fromOrdinal, toOrdinal, iteration];
    return this.runtime.transaction(async (client) => {
      // Stop and deadlines lock the run first too, so a pass never starts on an ended run.
      const run = await client.query(
        "select 1 from trigger_runs where id = $1 and status = 'running' for update",
        [triggerRunId],
      );
      if (run.rows.length === 0) return false;
      const rows = await client.query<PassRow>(
        `select distinct on (ordinal) status from (
           select ordinal, attempt, status from workflow_step_runs
            where trigger_run_id = $1 and ordinal between $2 and $3 and iteration = $4
            for update
         ) locked order by ordinal, attempt desc`,
        range,
      );
      const finished = rows.rows.every(
        ({ status }) => status === "succeeded" || status === "skipped",
      );
      if (rows.rows.length !== toOrdinal - fromOrdinal + 1 || !finished) return false;
      const added = await client.query(
        `insert into workflow_step_runs (trigger_run_id, step_id, ordinal, iteration, status)
         select distinct trigger_run_id, step_id, ordinal, iteration + 1,
                'pending'
           from workflow_step_runs
          where trigger_run_id = $1 and ordinal between $2 and $3 and iteration = $4
         on conflict (trigger_run_id, ordinal, iteration, attempt) do nothing
         returning id`,
        range,
      );
      if (added.rows.length === 0) return false;
      await client.query(
        "update workflow_step_runs set repeat_decided = true where trigger_run_id = $1 and ordinal = $2 and iteration = $3",
        [triggerRunId, toOrdinal, iteration],
      );
      return true;
    });
  }

  async markDecided(stepRunId: string): Promise<void> {
    await this.runtime.query("update workflow_step_runs set repeat_decided = true where id = $1", [
      stepRunId,
    ]);
  }

  async history(triggerRunId: string): Promise<WorkflowStepRunRecord[]> {
    const { rows } = await this.runtime.query<WorkflowStepRunRow & QueryRow>(
      `select step.*, run.payload_expiry_state is not null as payload_hidden
         from workflow_step_runs step join trigger_runs run on run.id = step.trigger_run_id
        where step.trigger_run_id = $1 order by step.iteration, step.ordinal, step.attempt`,
      [triggerRunId],
    );
    return rows.map(toWorkflowStepRunRecord);
  }
}
