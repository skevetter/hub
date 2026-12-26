import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";

export interface TriggerRevisionSummary {
  version: number;
  yaml: string;
  createdAt: Date;
  /** The member who saved it. Null for a credential, a sync or a member since removed. */
  authorName: string | null;
  sourceKind: "manual" | "github" | "project_migration";
  evidenceKind: string | null;
}

export interface TriggerRevisionStore {
  /** Saved versions of one trigger, newest first, older than `before` when it is given. */
  list(
    organizationId: string,
    triggerId: string,
    page: { before?: number; limit: number },
  ): Promise<TriggerRevisionSummary[]>;
  find(
    organizationId: string,
    triggerId: string,
    version: number,
  ): Promise<TriggerRevisionSummary | undefined>;
  /** The version a run's configuration was saved as. Undefined once its trigger is deleted. */
  forRun(
    organizationId: string,
    configurationRevisionId: string,
  ): Promise<{ triggerId: string; version: number } | undefined>;
}

const SELECT = `select revision.version, revision.yaml, revision.created_at, revision.source_kind,
    revision.source_evidence->>'kind' as evidence_kind, author.name as author_name
  from organization_trigger_revisions revision
  join organization_triggers trigger
    on trigger.id = revision.trigger_id and trigger.deleted_at is null
  left join "user" author on author.id = revision.created_by_user_id
  where revision.organization_id = $1 and revision.trigger_id = $2`;

/**
 * A save writes the trigger's version and the configuration runs use in one transaction, so the
 * version is the newest one with that content which is no newer than the configuration.
 */
const FOR_RUN = `select trigger.id as trigger_id, revision.version
  from project_configuration_revisions configuration
  join organization_triggers trigger
    on trigger.runtime_project_id = configuration.project_id and trigger.deleted_at is null
  join organization_trigger_revisions revision
    on revision.trigger_id = trigger.id
    and revision.content_hash = configuration.content_hash
    and revision.created_at <= configuration.created_at
  where configuration.organization_id = $1 and configuration.id = $2
  order by revision.version desc limit 1`;

interface RevisionRow extends QueryRow {
  version: number;
  yaml: string;
  created_at: Date;
  source_kind: TriggerRevisionSummary["sourceKind"];
  evidence_kind: string | null;
  author_name: string | null;
}

function toSummary(row: RevisionRow): TriggerRevisionSummary {
  return {
    version: row.version,
    yaml: row.yaml,
    createdAt: new Date(row.created_at),
    authorName: row.author_name,
    sourceKind: row.source_kind,
    evidenceKind: row.evidence_kind,
  };
}

export class TriggerRevisionRepository implements TriggerRevisionStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async list(organizationId: string, triggerId: string, page: { before?: number; limit: number }) {
    const { rows } = await this.runtime.query<RevisionRow>(
      `${SELECT} and ($3::int is null or revision.version < $3)
       order by revision.version desc limit $4`,
      [organizationId, triggerId, page.before ?? null, page.limit],
    );
    return rows.map(toSummary);
  }

  async find(organizationId: string, triggerId: string, version: number) {
    const { rows } = await this.runtime.query<RevisionRow>(`${SELECT} and revision.version = $3`, [
      organizationId,
      triggerId,
      version,
    ]);
    return rows[0] === undefined ? undefined : toSummary(rows[0]);
  }

  async forRun(organizationId: string, configurationRevisionId: string) {
    const { rows } = await this.runtime.query<QueryRow & { trigger_id: string; version: number }>(
      FOR_RUN,
      [organizationId, configurationRevisionId],
    );
    const [row] = rows;
    return row === undefined ? undefined : { triggerId: row.trigger_id, version: row.version };
  }
}
