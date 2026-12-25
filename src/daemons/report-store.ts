import type { DatabaseRuntime } from "../db/runtime/index.js";

export interface TimedOutReportStore {
  /**
   * Keeps what the agent of a timed-out execution had said. A deadline is settled in the database
   * with only its reason, and the words are in the Hub process that was following the agent.
   */
  record(executionId: string, report: string): Promise<void>;
  /**
   * Keeps what the agent of a succeeded execution had said, for run reads. Only the execution's
   * result holds it: the step's output, which later steps read, is unchanged. An inferred
   * completion already holds the closing message as its output.
   */
  recordSucceeded(executionId: string, report: string): Promise<void>;
}

export class TimedOutReportRepository implements TimedOutReportStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async recordSucceeded(executionId: string, report: string): Promise<void> {
    await this.runtime.query(
      `update agent_executions
       set result = result || jsonb_build_object('report', $2::text)
       where id = $1 and status = 'succeeded' and not result ? 'report'
         and result ->> 'completion' is distinct from 'inferred_from_turn_end'`,
      [executionId, report],
    );
  }

  async record(executionId: string, report: string): Promise<void> {
    await this.runtime.transaction(async (client) => {
      await client.query(
        `update agent_executions
         set result = result || jsonb_build_object('report', $2::text)
         where id = $1 and status = 'failed' and not result ? 'report'
           and result ->> 'reason' in ('step_idle_timeout', 'step_hard_timeout', 'whole_run_timeout')`,
        [executionId, report],
      );
      await client.query(
        `update workflow_step_runs
         set output = jsonb_build_object('status', 'failed', 'reason', failure_reason, 'report', $2::text)
         where agent_execution_id = $1 and status = 'timed_out' and output is null`,
        [executionId, report],
      );
    });
  }
}
