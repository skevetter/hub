import { PostgreSqlContainer } from "@testcontainers/postgresql";

interface TestPostgresOptions {
  image?: string;
  /** Daemon lifecycle tests wait on many small commits. Plan-shape tests need synchronous commit. */
  asyncCommit?: boolean;
}

// The Postgres 17 image declares this path as a VOLUME. Mounting tmpfs over it keeps interrupted
// tests from leaking anonymous volumes. Postgres 18 images use a different path.
const DATA_DIRECTORY = "/var/lib/postgresql/data";

// Commit flushes dominate query latency on a loaded runner, and the pool gives a query 3
// seconds. These throwaway containers never need crash safety.
export function testPostgresContainer({
  image = "postgres:17-alpine",
  asyncCommit = false,
}: TestPostgresOptions = {}): PostgreSqlContainer {
  const settings = ["fsync=off", "full_page_writes=off"];
  if (asyncCommit) settings.push("synchronous_commit=off");
  return new PostgreSqlContainer(image)
    .withTmpFs({ [DATA_DIRECTORY]: "rw" })
    .withCommand(["postgres", ...settings.flatMap((setting) => ["-c", setting])]);
}
