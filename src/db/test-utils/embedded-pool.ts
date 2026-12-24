import type { PGlite } from "@electric-sql/pglite";

export interface Instance {
  client: PGlite;
}

interface Pool {
  idle: Instance[];
  snapshot?: Promise<Blob | File>;
  fileScoped: (() => void)[];
}

// One pool per worker process: it outlives Vitest's per-file module reset.
declare global {
  var hubTestDatabasePool: Pool | undefined;
}
export const pool = (globalThis.hubTestDatabasePool ??= { idle: [], fileScoped: [] });
