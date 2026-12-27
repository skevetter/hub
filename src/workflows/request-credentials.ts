import {
  parseConnectionTemplate,
  resolveConnectionTemplate,
} from "../config/connection-template.js";
import type { GitHubInstallationScope } from "../config/github-authority.js";

/** The request a connection's token is about to be put on. */
export interface RequestTarget {
  method: string;
  url: URL;
  body: string | undefined;
  github?: GitHubInstallationScope | undefined;
}

export interface RequestToken {
  token: string;
  /** A JSON body to send in place of the rendered one, when the provider had to check it. */
  jsonBody?: string | undefined;
  /** Ends a token minted for this one request. */
  release?: (() => Promise<void>) | undefined;
}

export interface RequestCredentials {
  /** Refuses, by throwing, any target the connection's token may not be sent to. */
  token: (
    projectId: string,
    slug: string,
    value: string,
    target: RequestTarget,
  ) => Promise<RequestToken>;
  /** A stored key, refusing by throwing any host it was not saved for. */
  key: (projectId: string, name: string, url: URL) => Promise<string>;
}

export interface ResolvedHeaders {
  headers: Record<string, string>;
  jsonBody: string | undefined;
  /** Values to remove from anything the request brings back. */
  secrets: readonly string[];
  release: () => Promise<void>;
}

/** Fills the connection and stored key references in the headers for one request. */
export async function resolveRequestHeaders(input: {
  credentials: RequestCredentials | undefined;
  projectId: string;
  target: RequestTarget;
  headers: Readonly<Record<string, string>>;
}): Promise<ResolvedHeaders> {
  const { credentials, projectId } = input;
  const issued = new Map<string, Promise<RequestToken>>();
  const secrets: string[] = [];
  const releases: (() => Promise<void>)[] = [];
  let { body } = input.target;
  let jsonBody: string | undefined;
  const release = async () => {
    await Promise.all(releases.map((end) => end()));
  };
  const issue = async (slug: string, value: string) => {
    if (credentials === undefined) throw new Error("this Hub cannot resolve connections");
    const result = await credentials.token(projectId, slug, value, { ...input.target, body });
    secrets.push(result.token);
    if (result.release !== undefined) releases.push(result.release);
    if (result.jsonBody !== undefined) {
      body = result.jsonBody;
      jsonBody = result.jsonBody;
    }
    return result;
  };
  const storedKey = async (name: string) => {
    if (credentials === undefined) throw new Error("this Hub cannot read stored keys");
    const value = await credentials.key(projectId, name, input.target.url);
    secrets.push(value);
    return value;
  };
  try {
    const headers: Record<string, string> = {};
    for (const [name, template] of Object.entries(input.headers)) {
      if (parseConnectionTemplate(template, "environment", { keys: true }).length === 0) {
        headers[name] = template;
        continue;
      }
      headers[name] = await resolveConnectionTemplate(
        template,
        async (slug, value) => {
          const key = `${slug}.${value}`;
          const pending = issued.get(key) ?? issue(slug, value);
          issued.set(key, pending);
          return (await pending).token;
        },
        {},
        { path: `request header ${name}`, storedKey },
      );
    }
    return { headers, jsonBody, secrets, release };
  } catch (error) {
    await release();
    throw error;
  }
}
