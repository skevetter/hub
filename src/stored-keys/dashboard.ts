import { capabilitiesFor } from "../auth/organization-policy.js";
import type { AuthServer } from "../auth/server.js";
import type { Database } from "../db/types.js";
import { resolveRouteTenant } from "../projects/access.js";
import { ProjectCommandError } from "../projects/command-error.js";
import { checkUrl, findService } from "../services/catalog.js";
import { sendKeyCheck, type KeyTestResult } from "../services/test-key.js";
import { createRequestSender, type SendRequest } from "../workflows/http-request.js";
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
  /** Replaces the transport of a key test. */
  sendRequest?: SendRequest;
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

  async test(
    request: Request,
    organizationSlug: string,
    input: { serviceId: string; name: string },
  ): Promise<KeyTestResult> {
    const organizationId = await this.manage(request, organizationSlug);
    const service = findService(input.serviceId);
    if (service === undefined) throw new ProjectCommandError("not_found");
    const saved = await this.options.database.storedKeys.find(organizationId, input.name);
    const url = saved === undefined ? null : checkUrl(service, saved);
    if (url === null) throw new ProjectCommandError("not_found");
    return sendKeyCheck({
      service,
      keyName: input.name,
      url,
      organizationId,
      storedKeys: this.options.storedKeys,
      send: this.options.sendRequest ?? createRequestSender(),
    });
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
