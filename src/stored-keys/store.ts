import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";

/** What may be shown about a stored key. The value is never part of it. */
export interface StoredKeySummary {
  name: string;
  hosts: string[];
  updatedAt: Date;
}

export interface SealedKey {
  id: string;
  hosts: string[];
  sealedValue: string;
}

export interface StoredKeyStore {
  list(organizationId: string): Promise<StoredKeySummary[]>;
  find(organizationId: string, name: string): Promise<SealedKey | undefined>;
  /** Replaces the key of the same name. */
  save(organizationId: string, key: SealedKey & { name: string }, now: Date): Promise<void>;
  remove(organizationId: string, name: string): Promise<void>;
}

interface SummaryRow extends QueryRow {
  name: string;
  hosts: string[];
  updated_at: Date;
}

interface SealedRow extends QueryRow {
  id: string;
  hosts: string[];
  sealed_value: string;
}

export class StoredKeyRepository implements StoredKeyStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async list(organizationId: string): Promise<StoredKeySummary[]> {
    const { rows } = await this.runtime.query<SummaryRow>(
      "select name, hosts, updated_at from stored_keys where organization_id = $1 order by name",
      [organizationId],
    );
    return rows.map((row) => ({ name: row.name, hosts: row.hosts, updatedAt: row.updated_at }));
  }

  async find(organizationId: string, name: string): Promise<SealedKey | undefined> {
    const { rows } = await this.runtime.query<SealedRow>(
      "select id, hosts, sealed_value from stored_keys where organization_id = $1 and name = $2",
      [organizationId, name],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : { id: row.id, hosts: row.hosts, sealedValue: row.sealed_value };
  }

  async save(organizationId: string, key: SealedKey & { name: string }, now: Date): Promise<void> {
    // The id is part of what the value is sealed to, so a replacement brings its own.
    await this.runtime.query(
      `insert into stored_keys (id, organization_id, name, hosts, sealed_value, updated_at)
       values ($1, $2, $3, $4::jsonb, $5, $6)
       on conflict (organization_id, name)
       do update set id = excluded.id, hosts = excluded.hosts,
         sealed_value = excluded.sealed_value, updated_at = excluded.updated_at`,
      [key.id, organizationId, key.name, JSON.stringify(key.hosts), key.sealedValue, now],
    );
  }

  async remove(organizationId: string, name: string): Promise<void> {
    await this.runtime.query("delete from stored_keys where organization_id = $1 and name = $2", [
      organizationId,
      name,
    ]);
  }
}
