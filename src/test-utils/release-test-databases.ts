import { afterAll } from "vitest";
import { pool } from "../db/test-utils/embedded-pool.js";

// Returns instances acquired outside a test (in `beforeAll`) once their file has finished.
afterAll(() => {
  for (const release of pool.fileScoped.splice(0)) release();
});
