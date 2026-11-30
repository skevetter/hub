import { PostgreSqlContainer } from "@testcontainers/postgresql";

// Commit flushes dominate query latency on a loaded runner, and the pool gives a query 3
// seconds. These throwaway containers never need crash safety.
export function testPostgresContainer(image = "postgres:17-alpine"): PostgreSqlContainer {
  return new PostgreSqlContainer(image).withCommand([
    "postgres",
    "-c",
    "fsync=off",
    "-c",
    "synchronous_commit=off",
    "-c",
    "full_page_writes=off",
  ]);
}
