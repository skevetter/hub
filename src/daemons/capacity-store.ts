import type { DatabaseRuntime, QueryHandle, QueryRow } from "../db/runtime/index.js";
import { wakeupDaemonUuid } from "../db/workflow-wakeups.js";
import { writeOfflineMark } from "./offline-store.js";
import { noRoomReason, readDaemonWaitMark, type DaemonWaitMark } from "./capacity-mark.js";

/** An agent step asking for a place. */
export interface RoomRequest {
  runId: string;
  stepRunId: string;
  /** Names the conversation the step continues, or null when it starts its own agent. */
  agentKey: string | null;
}

export interface FullDaemon {
  daemonId: string;
  /** The daemon's slug. */
  daemon: string;
  agents: number;
  limit: number;
  /** An older run is waiting for it, so this one cannot be next. */
  behind: boolean;
}

export interface DaemonLoad {
  daemonId: string;
  maxAgents: number | null;
  /** Agents which workflow steps have running there now. */
  agents: number;
}

export interface CapacityStore {
  /** False when the organization has no such daemon. Null takes the limit away. */
  setMaxAgents(
    organizationId: string,
    daemonId: string,
    maxAgents: number | null,
  ): Promise<boolean>;
  listLoads(organizationId: string): Promise<DaemonLoad[]>;
  /** Of these daemons, those with no room for this step now. */
  full(daemonIds: readonly string[], request: RoomRequest): Promise<FullDaemon[]>;
  markWaiting(stepRunId: string, mark: DaemonWaitMark): Promise<void>;
  /** A step which could not be sent because none of these daemons is there. */
  markOffline(stepRunId: string, daemons: readonly string[]): Promise<void>;
}

/** Each running agent once, however many executions share its conversation. */
const AGENT_KEY = `case when launch_intent -> 'continuation' ->> 'key' is null then id::text
  else project_id::text || ':' || (launch_intent -> 'continuation' ->> 'key') end`;

const ON_DAEMON = `status in ('spawning', 'running') and workflow_step_run_id is not null
  and coalesce(daemon_id::text, launch_intent -> 'environment' ->> 'daemonId') = $1::text`;

export function agentKeyOf(projectId: string, key: string | null | undefined): string | null {
  return key === null || key === undefined ? null : `${projectId}:${key}`;
}

interface RoomRow extends QueryRow {
  slug: string;
  max_agents: number | null;
  agents: number;
  joins: boolean;
  behind: boolean;
}

async function readRoom(
  client: QueryHandle,
  daemonId: string,
  { runId, agentKey }: RoomRequest,
): Promise<FullDaemon | undefined> {
  // Only an enrolled daemon has a uuid, and only it can have a limit.
  if (wakeupDaemonUuid(daemonId) === null) return undefined;
  const { rows } = await client.query<RoomRow>(
    `select daemons.slug, daemons.max_agents,
       (select count(distinct ${AGENT_KEY})::int from agent_executions where ${ON_DAEMON}) as agents,
       exists (select 1 from agent_executions
               where ${ON_DAEMON} and ${AGENT_KEY} = $3::text) as joins,
       exists (
         select 1 from workflow_step_runs step
         join trigger_runs waiting on waiting.id = step.trigger_run_id
         join trigger_runs asking on asking.id = $2
         where waiting.status = 'running' and step.status = 'pending'
           and step.output -> 'daemon_wait' -> 'daemons' @> to_jsonb($1::text)
           and (waiting.created_at, waiting.id) < (asking.created_at, asking.id)
       ) as behind
     from daemons where daemons.id = $1::uuid`,
    [daemonId, runId, agentKey],
  );
  const row = rows[0];
  if (row === undefined || row.max_agents === null || row.joins) return undefined;
  if (row.agents < row.max_agents && !row.behind) return undefined;
  return {
    daemonId,
    daemon: row.slug,
    agents: row.agents,
    limit: row.max_agents,
    behind: row.behind,
  };
}

async function writeMark(client: QueryHandle, stepRunId: string, mark: DaemonWaitMark) {
  await client.query(
    `update workflow_step_runs set output = $2
     where id = $1 and status = 'pending' and output is distinct from $2::jsonb`,
    [stepRunId, { daemon_wait: mark }],
  );
}

export interface RoomClaim extends RoomRequest {
  daemonId: string;
  /** Every daemon which would do for this step. */
  wanted: readonly string[];
}

export type RoomVerdict =
  | { full: FullDaemon }
  /** `next` is a run waiting for the same daemon, which may now be first in line. */
  | { full?: undefined; next: string | undefined };

/**
 * Takes a place inside the transaction which creates the execution. Claims for one daemon are
 * answered one at a time, so the count cannot be passed twice.
 */
export async function claimRoomOnClient(
  client: QueryHandle,
  claim: RoomClaim,
): Promise<RoomVerdict> {
  const { daemonId, stepRunId, agentKey, wanted } = claim;
  if (wakeupDaemonUuid(daemonId) === null) return { next: undefined };
  const { rows } = await client.query<{ capped: boolean }>(
    "select max_agents is not null as capped from daemons where id = $1",
    [daemonId],
  );
  if (rows[0]?.capped !== true) {
    await clearMark(client, stepRunId);
    return { next: undefined };
  }
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `daemon-capacity:${daemonId}`,
  ]);
  const full = await readRoom(client, daemonId, claim);
  if (full !== undefined) {
    const { daemon, agents, limit } = full;
    await writeMark(client, stepRunId, {
      daemons: [...wanted],
      agent_key: agentKey,
      daemon,
      agents,
      limit,
    });
    return { full };
  }
  await clearMark(client, stepRunId);
  const waiting = await client.query<{ id: string }>(
    `select waiting.id from workflow_step_runs step
     join trigger_runs waiting on waiting.id = step.trigger_run_id
     where waiting.status = 'running' and step.status = 'pending'
       and step.output -> 'daemon_wait' -> 'daemons' @> to_jsonb($1::text)
       and step.id <> $2
     order by waiting.created_at, waiting.id limit 1`,
    [daemonId, stepRunId],
  );
  return { next: waiting.rows[0]?.id };
}

async function clearMark(client: QueryHandle, stepRunId: string) {
  await client.query(
    `update workflow_step_runs set output = null
     where id = $1 and (output -> 'daemon_wait' is not null or output -> 'daemon_offline' is not null)`,
    [stepRunId],
  );
}

/** Why a run which reached its deadline never started, when it was waiting for room. */
export async function readNoRoomReason(
  client: QueryHandle,
  runId: string,
): Promise<string | undefined> {
  const { rows } = await client.query<{ output: unknown }>(
    `select output from workflow_step_runs
     where trigger_run_id = $1 and status = 'pending' and output -> 'daemon_wait' is not null
     limit 1`,
    [runId],
  );
  const mark = readDaemonWaitMark(rows[0]?.output);
  return mark === undefined ? undefined : noRoomReason(mark.daemon);
}

export class CapacityRepository implements CapacityStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async setMaxAgents(organizationId: string, daemonId: string, maxAgents: number | null) {
    const { rowCount } = await this.runtime.query(
      `update daemons set max_agents = $3
       from machines
       where daemons.id = $2 and machines.id = daemons.machine_id and machines.org_id = $1`,
      [organizationId, daemonId, maxAgents],
    );
    return rowCount === 1;
  }

  async listLoads(organizationId: string): Promise<DaemonLoad[]> {
    const { rows } = await this.runtime.query<{
      id: string;
      max_agents: number | null;
      agents: number;
    }>(
      `select daemons.id, daemons.max_agents, count(distinct busy.agent)::int as agents
       from daemons
       left join (
         select coalesce(daemon_id::text, launch_intent -> 'environment' ->> 'daemonId') as daemon,
           ${AGENT_KEY} as agent
         from agent_executions
         where organization_id = $1 and status in ('spawning', 'running')
           and workflow_step_run_id is not null
       ) busy on busy.daemon = daemons.id::text
       where daemons.organization_id = $1
       group by daemons.id`,
      [organizationId],
    );
    return rows.map((row) => ({
      daemonId: row.id,
      maxAgents: row.max_agents,
      agents: row.agents,
    }));
  }

  async full(daemonIds: readonly string[], request: RoomRequest): Promise<FullDaemon[]> {
    const full: FullDaemon[] = [];
    for (const daemonId of daemonIds) {
      const room = await readRoom(this.runtime, daemonId, request);
      if (room !== undefined) full.push(room);
    }
    return full;
  }

  markOffline(stepRunId: string, daemons: readonly string[]): Promise<void> {
    return writeOfflineMark(this.runtime, stepRunId, daemons);
  }

  markWaiting(stepRunId: string, mark: DaemonWaitMark): Promise<void> {
    return writeMark(this.runtime, stepRunId, mark);
  }
}
