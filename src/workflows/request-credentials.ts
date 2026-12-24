import {
  parseConnectionTemplate,
  resolveConnectionTemplate,
} from "../config/connection-template.js";
import type { ConnectionResolver } from "../config/connections.js";

export interface RequestCredentials {
  connectionsForProject: (projectId: string) => ConnectionResolver;
  /** Ends a token minted for one request. */
  revoke?: ((token: string) => Promise<void>) | undefined;
}

/** The only hosts each provider's token is ever sent to. */
const PROVIDER_HOSTS: Readonly<Record<string, readonly string[]>> = {
  github: ["api.github.com", "uploads.github.com"],
};

export interface ResolvedHeaders {
  headers: Record<string, string>;
  /** Values to remove from anything the request brings back. */
  secrets: readonly string[];
  release: () => Promise<void>;
}

/**
 * Fills the connection references in the headers. A connection's token goes only to its own
 * provider, so a trigger cannot send it anywhere else. A value from a provider with no listed
 * host is refused.
 */
export async function resolveRequestHeaders(input: {
  credentials: RequestCredentials | undefined;
  projectId: string;
  host: string;
  headers: Readonly<Record<string, string>>;
}): Promise<ResolvedHeaders> {
  const { credentials, projectId, host } = input;
  const secrets: string[] = [];
  const release = async () => {
    const revoke = credentials?.revoke;
    if (revoke !== undefined) await Promise.all(secrets.map((secret) => revoke(secret)));
  };
  try {
    const headers: Record<string, string> = {};
    for (const [name, template] of Object.entries(input.headers)) {
      if (parseConnectionTemplate(template).length === 0) {
        headers[name] = template;
        continue;
      }
      if (credentials === undefined) throw new Error("this Hub cannot resolve connections");
      const resolver = credentials.connectionsForProject(projectId);
      headers[name] = await resolveConnectionTemplate(
        template,
        async (slug, value) => {
          let provider: string | undefined;
          const secret = await resolver(slug, value, {
            registerToken: (lease) => {
              provider = lease.provider;
            },
          });
          secrets.push(secret);
          if (provider === undefined || !PROVIDER_HOSTS[provider]?.includes(host)) {
            throw new Error(
              `connection ${slug} cannot be used with ${host}: a connection's token is only sent to its own service`,
            );
          }
          return secret;
        },
        {},
        `request header ${name}`,
      );
    }
    return { headers, secrets, release };
  } catch (error) {
    await release();
    throw error;
  }
}
