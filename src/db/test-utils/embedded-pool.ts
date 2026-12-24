import type { PGlite } from "@electric-sql/pglite";
import type { Database } from "../types.js";

export interface Instance {
  client: PGlite;
}

interface Pool {
  idle: Instance[];
  snapshot?: Promise<Blob | File>;
  fileScoped: (() => void)[];
  shared?: Promise<Database>;
}

// One pool per worker process: it outlives Vitest's per-file module reset.
declare global {
  var hubTestDatabasePool: Pool | undefined;
}
export const pool = (globalThis.hubTestDatabasePool ??= { idle: [], fileScoped: [] });
