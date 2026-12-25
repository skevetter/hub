import { capabilitiesFor } from "../auth/organization-policy.js";
import type { AuthServer } from "../auth/server.js";
import type { Database } from "../db/types.js";
import { resolveRouteTenant } from "../projects/access.js";
import { ProjectCommandError } from "../projects/command-error.js";
import type { StoredKeyInput } from "./input.js";
import type { StoredKeys } from "./keys.js";

export interface StoredKeyView {
  name: string;
  hosts: string[];
  updatedAt: string;
}

export interface StoredKeyList {
  /** False until the operator sets the secrets key; nothing can be saved or used before. */
  available: boolean;
  keys: StoredKeyView[];
}

export interface StoredKeyDashboardOptions {
  database: Database;
  auth: AuthServer;
  storedKeys: StoredKeys;
}

/** Only people who may manage the organization's resources see or change its stored keys. */
export class StoredKeyDashboard {
  constructor(private readonly options: StoredKeyDashboardOptions) {}

  async list(request: Request, organizationSlug: string): Promise<StoredKeyList> {
    const organizationId = await this.manage(request, organizationSlug);
    const keys = await this.options.database.storedKeys.list(organizationId);
    return {
      available: this.options.storedKeys.available,
      keys: keys.map(({ name, hosts, updatedAt }) => ({
        name,
        hosts,
        updatedAt: updatedAt.toISOString(),
      })),
    };
  }

  async save(request: Request, organizationSlug: string, input: StoredKeyInput): Promise<void> {
    const organizationId = await this.manage(request, organizationSlug);
    await this.options.storedKeys.save(organizationId, input, new Date());
  }

  async remove(request: Request, organizationSlug: string, name: string): Promise<void> {
    const organizationId = await this.manage(request, organizationSlug);
    await this.options.database.storedKeys.remove(organizationId, name);
  }

  private async manage(request: Request, organizationSlug: string): Promise<string> {
    const { tenant } = await resolveRouteTenant(this.options.auth, this.options.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    return tenant.organization.id;
  }
}
