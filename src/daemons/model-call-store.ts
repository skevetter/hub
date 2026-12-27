import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { ModelCallEvidence } from "./model-call.js";

export class ModelCallRepository {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async record(executionId: string, evidence: ModelCallEvidence): Promise<void> {
    await this.runtime.query(
      `update agent_executions
          set result = coalesce(result, '{}') ||
            jsonb_build_object('modelCall', coalesce(result -> 'modelCall', '{}') || $2::jsonb)
        where id = $1 and status in ('spawning', 'running')`,
      [executionId, evidence],
    );
  }
}
