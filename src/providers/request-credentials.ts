import type { Database, OrganizationConnectionUsage } from "../db/types.js";
import type { StoredKeys } from "../stored-keys/keys.js";
import type { RequestCredentials } from "../workflows/request-credentials.js";
import type { ProviderRegistration } from "./registration.js";

/** The connection exists, but its provider application is not set up in this process. */
export class ConnectionNotReadyError extends Error {
  constructor(slug: string) {
    super(`connection capability is unavailable: ${slug}`);
    this.name = "ConnectionNotReadyError";
  }
}

/**
 * The connection tokens a request step may carry. The slug picks one connection of the project's
 * organization, and its provider decides where that token may go.
 */
export function createRequestCredentials(
  database: Database | null,
  registrations: readonly ProviderRegistration[],
  storedKeys: StoredKeys | undefined,
): RequestCredentials | undefined {
  if (database === null) return undefined;
  return {
    async key(projectId, name, url) {
      if (storedKeys === undefined) throw new Error("this Hub cannot read stored keys");
      return storedKeys.reveal(projectId, name, url);
    },
    async token(projectId, slug, value, target) {
      if (value !== "token") throw new Error(`unsupported connection value: ${value}`);
      const project = await database.findProjectById(projectId);
      if (project === undefined) throw new Error("execution project unavailable");
      const { organizationId } = project;
      const usage = await database.organizationConnectionUsage(organizationId);
      const provider = providerOf(usage, organizationId, slug);
      if (target.github !== undefined && provider !== "github") {
        throw new Error(`connection ${slug} is not a GitHub connection`);
      }
      const credential = registrations.find(
        (registration) => registration.connection.name === provider,
      )?.requestCredential;
      if (credential === undefined) {
        throw new ConnectionNotReadyError(slug);
      }
      if (!credential.hosts.includes(target.url.host)) {
        throw new Error(
          `connection ${slug} cannot be used with ${target.url.host}: a connection's token is only sent to its own service`,
        );
      }
      return credential.issue(organizationId, slug, target);
    },
  };
}

function providerOf(usage: OrganizationConnectionUsage, organizationId: string, slug: string) {
  const matches = (["github", "discord", "slack", "linear"] as const).flatMap((provider) =>
    usage[provider]
      .filter(
        (connection) => connection.organizationId === organizationId && connection.slug === slug,
      )
      .map(() => provider),
  );
  const [provider, ...others] = matches;
  if (provider === undefined) throw new Error(`connection slug is unavailable: ${slug}`);
  if (others.length > 0) throw new Error(`connection slug is ambiguous: ${slug}`);
  return provider;
}
