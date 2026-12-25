export const APPLIED_MIGRATIONS_QUERY = "select created_at from drizzle.__drizzle_migrations";

export interface AppliedMigration {
  created_at: number | string | null;
}

/**
 * Drizzle skips a migration that is older than the newest applied one, without an error. Throwing
 * here keeps Hub from serving code that expects tables it does not have.
 */
export function assertNoSkippedMigrations(
  migrations: readonly { folderMillis: number }[],
  applied: readonly AppliedMigration[],
): void {
  const recorded = new Set(applied.map((row) => Number(row.created_at)));
  const found = migrations.filter((migration) => recorded.has(migration.folderMillis)).length;
  if (found < migrations.length) {
    throw new Error(`database migrations were skipped: ${found} of ${migrations.length} applied`);
  }
}
