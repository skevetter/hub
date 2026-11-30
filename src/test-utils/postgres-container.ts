import { PostgreSqlContainer } from "@testcontainers/postgresql";

interface TestPostgresOptions {
  image?: string;
  /** Daemon lifecycle tests wait on many small commits. Plan-shape tests need synchronous commit. */
  asyncCommit?: boolean;
}

// Commit flushes dominate query latency on a loaded runner, and the pool gives a query 3
// seconds. These throwaway containers never need crash safety.
export function testPostgresContainer({
  image = "postgres:17-alpine",
  asyncCommit = false,
}: TestPostgresOptions = {}): PostgreSqlContainer {
  const settings = ["fsync=off", "full_page_writes=off"];
  if (asyncCommit) settings.push("synchronous_commit=off");
  return new PostgreSqlContainer(image).withCommand([
    "postgres",
    ...settings.flatMap((setting) => ["-c", setting]),
  ]);
}
