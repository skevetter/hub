import { PostgreSqlContainer } from "@testcontainers/postgresql";

interface TestPostgresOptions {
  image?: string;
  /** Daemon lifecycle tests wait on many small commits. Plan-shape tests need synchronous commit. */
  asyncCommit?: boolean;
}

const DATA_DIRECTORY = "/var/lib/postgresql/data";

// Commit flushes dominate query latency on a loaded runner, and the pool gives a query 3
// seconds. These throwaway containers never need crash safety. The image declares its data
// directory as a volume, so a container that is killed before stop() leaves an anonymous volume
// behind; a tmpfs mount on the same path means no volume is ever created.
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
