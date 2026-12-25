import { randomUUID } from "node:crypto";
import type { Database } from "../db/types.js";
import type { KeyCipher } from "./cipher.js";
import type { StoredKeyInput } from "./input.js";

const NOT_CONFIGURED = "stored keys are off: set PASEO_HUB_SECRETS_KEY and restart Hub";

/** Why a run could not have its key. The message names the key and host, never the value. */
export class StoredKeyError extends Error {
  readonly code = "stored_key_unavailable";
}

export interface StoredKeys {
  /** False until the operator gives Hub a secrets key. */
  readonly available: boolean;
  save(organizationId: string, input: StoredKeyInput, now: Date): Promise<void>;
  /** The value, for one request to `url`. Refuses any host the key was not saved for. */
  reveal(projectId: string, name: string, url: URL): Promise<string>;
  /** The same, for a request no project makes, such as testing the key. */
  revealForOrganization(organizationId: string, name: string, url: URL): Promise<string>;
}

export function createStoredKeys(
  database: Pick<Database, "storedKeys" | "findProjectById">,
  cipher: KeyCipher | undefined,
): StoredKeys {
  async function open(organizationId: string, name: string, url: URL) {
    const found = await database.storedKeys.find(organizationId, name);
    if (found === undefined) throw new StoredKeyError(`there is no stored key named ${name}`);
    if (url.protocol !== "https:" || !found.hosts.includes(url.host)) {
      throw new StoredKeyError(`stored key ${name} may not be sent to ${url.host}`);
    }
    if (cipher === undefined) throw new StoredKeyError(NOT_CONFIGURED);
    try {
      return cipher.open(found.sealedValue, sealContext(organizationId, found.id, found.hosts));
    } catch {
      throw new StoredKeyError(
        `stored key ${name} cannot be read with this Hub's secrets key; save it again`,
      );
    }
  }
  return {
    available: cipher !== undefined,
    async save(organizationId, input, now) {
      if (cipher === undefined) throw new Error(NOT_CONFIGURED);
      const id = randomUUID();
      const hosts = [...new Set(input.hosts)];
      const sealedValue = cipher.seal(input.value, sealContext(organizationId, id, hosts));
      await database.storedKeys.save(
        organizationId,
        { id, name: input.name, hosts, sealedValue },
        now,
      );
    },
    async reveal(projectId, name, url) {
      const project = await database.findProjectById(projectId);
      if (project === undefined) throw new Error("execution project unavailable");
      return open(project.organizationId, name, url);
    },
    revealForOrganization: open,
  };
}

/** A value only opens for the organization and hosts it was saved for. */
function sealContext(organizationId: string, id: string, hosts: readonly string[]): string {
  return JSON.stringify([organizationId, id, hosts]);
}
