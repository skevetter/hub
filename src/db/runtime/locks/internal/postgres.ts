import type { TransactionHandle } from "../../index.js";
import type { LockConnection, Locks } from "../index.js";
import { reportFailure } from "../../../../failures/index.js";

export class PostgresLocks implements Locks {
  constructor(
    private readonly withConnection: <T>(
      operation: (connection: LockConnection) => Promise<T>,
    ) => Promise<T>,
  ) {}

  withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.withConnection(async (connection) => {
      await connection.query(`select pg_advisory_lock(hashtextextended($1, 0))`, [key]);
      try {
        return await operation();
      } finally {
        try {
          await connection.query(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key]);
        } catch (error) {
          // A session lock that was not released would stay with this pooled connection.
          connection.discard();
          reportFailure(error, {
            operation: "database.postgres.advisory_lock.release",
            component: "database",
          });
        }
      }
    });
  }

  async withTxLock(transaction: TransactionHandle, key: string): Promise<void> {
    await transaction.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
  }

  async tryTxLock(transaction: TransactionHandle, key: string): Promise<boolean> {
    const result = await transaction.query<{ acquired: boolean }>(
      `select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as acquired`,
      [key],
    );
    return result.rows[0]?.acquired === true;
  }
}
