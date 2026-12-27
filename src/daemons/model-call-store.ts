import type { DatabaseRuntime, QueryHandle } from "../db/runtime/index.js";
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

/** Silence from an agent says nothing when Hub cannot hear its daemon. */
export async function isHeard(client: QueryHandle, daemonId: string | null): Promise<boolean> {
  const { rows } = await client.query(
    "select 1 from daemons where id = $1 and presence = 'connected'",
    [daemonId],
  );
  return rows.length > 0;
}
