import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import type { ConcurrencyMode } from "../config/concurrency.js";
import { countUnstartedRuns } from "../db/unstarted-runs.js";

/** The runs a limit is counted across: one trigger's, in one group. */
export interface ConcurrencySlot {
  projectId: string;
  /** Names the trigger and the rendered group together. */
  group: string;
}

export interface ConcurrencyRequest extends ConcurrencySlot {
  runId: string;
  limit: number;
  whenFull: ConcurrencyMode;
  now: Date;
}

export type ConcurrencyVerdict =
  | { kind: "start" }
  /** `behind` says an older run of the slot is waiting too, so this one cannot start next. */
  | { kind: "wait"; behind?: boolean }
  /** The run is the newest, and these are in its way. */
  | { kind: "supersede"; runIds: string[] };

export interface ConcurrencyStore {
  /** Starts the run when a slot is free. Calls for one slot are answered one at a time. */
  admit(request: ConcurrencyRequest): Promise<ConcurrencyVerdict>;
  markSuperseded(runId: string, supersededByRunId: string): Promise<void>;
  /** The run next in line, when any is waiting. */
  oldestWaiting(slot: ConcurrencySlot): Promise<string | undefined>;
  /** Unfinished runs of the same slot which a waiting run starts after. */
  countAhead(runId: string): Promise<number>;
  /** The unfinished runs of a slot, oldest first. */
  occupants(slot: ConcurrencySlot): Promise<string[]>;
  /** Runs of one trigger which turning it off or deleting it would cancel. */
  countUnstarted(organizationId: string, triggerId: string): Promise<number>;
}

interface MemberRow extends QueryRow {
  id: string;
  started: boolean;
}

export class ConcurrencyRepository implements ConcurrencyStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async admit(request: ConcurrencyRequest): Promise<ConcurrencyVerdict> {
    const { runId, projectId, group, now } = request;
    return this.runtime.transaction(async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `concurrency:${projectId}:${group}`,
      ]);
      // Only on the first look: rewriting the same value would still write a new row.
      await client.query(
        `update trigger_runs set concurrency_group = $2
         where id = $1 and concurrency_group is distinct from $2`,
        [runId, group],
      );
      // Oldest first, which is the order waiting runs start in.
      const { rows } = await client.query<MemberRow>(
        `select id, concurrency_started_at is not null as started from trigger_runs
         where project_id = $1 and concurrency_group = $2 and status = 'running'
         order by created_at, id`,
        [projectId, group],
      );
      const verdict = decide(rows, request);
      if (verdict.kind === "start") {
        await client.query(
          `update trigger_runs set concurrency_started_at = coalesce(concurrency_started_at, $2)
           where id = $1`,
          [runId, now],
        );
      }
      return verdict;
    });
  }

  async markSuperseded(runId: string, supersededByRunId: string): Promise<void> {
    await this.runtime.query("update trigger_runs set superseded_by_run_id = $2 where id = $1", [
      runId,
      supersededByRunId,
    ]);
  }

  async oldestWaiting({ projectId, group }: ConcurrencySlot): Promise<string | undefined> {
    const { rows } = await this.runtime.query<{ id: string }>(
      `select id from trigger_runs
       where project_id = $1 and concurrency_group = $2 and status = 'running'
         and concurrency_started_at is null
       order by created_at, id limit 1`,
      [projectId, group],
    );
    return rows[0]?.id;
  }

  async occupants({ projectId, group }: ConcurrencySlot): Promise<string[]> {
    const { rows } = await this.runtime.query<{ id: string }>(
      `select id from trigger_runs
       where project_id = $1 and concurrency_group = $2 and status = 'running'
       order by created_at, id`,
      [projectId, group],
    );
    return rows.map(({ id }) => id);
  }

  countUnstarted(organizationId: string, triggerId: string): Promise<number> {
    return countUnstartedRuns(this.runtime, organizationId, triggerId);
  }

  async countAhead(runId: string): Promise<number> {
    const { rows } = await this.runtime.query<{ ahead: number }>(
      `select count(*)::int as ahead from trigger_runs waiting
       join trigger_runs other
         on other.project_id = waiting.project_id
        and other.concurrency_group = waiting.concurrency_group
        and other.status = 'running' and other.id <> waiting.id
       where waiting.id = $1
         and (other.concurrency_started_at is not null
           or (other.created_at, other.id) < (waiting.created_at, waiting.id))`,
      [runId],
    );
    return rows[0]?.ahead ?? 0;
  }
}

/** `members` are the slot's unfinished runs, oldest first, the asking run among them. */
function decide(members: MemberRow[], request: ConcurrencyRequest): ConcurrencyVerdict {
  const position = members.findIndex((member) => member.id === request.runId);
  const self = members[position];
  if (self === undefined) return { kind: "wait" };
  if (self.started) return { kind: "start" };
  const started = members.filter((member) => member.started).length;
  const olderWaiting = members.slice(0, position).some((member) => !member.started);
  if (started < request.limit && !olderWaiting) return { kind: "start" };
  const newestWaiting = members.findLast((member) => !member.started);
  if (request.whenFull !== "cancel_running" || newestWaiting?.id !== self.id) {
    return { kind: "wait", behind: olderWaiting };
  }
  // The newest `limit` runs stay; the rest make way for them.
  const runIds = members.slice(0, -request.limit).map((member) => member.id);
  return runIds.length === 0
    ? { kind: "wait", behind: olderWaiting }
    : { kind: "supersede", runIds };
}
