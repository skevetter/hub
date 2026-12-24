import type { AuthServer } from "../auth/server.js";
import type { Database } from "../db/types.js";
import { capabilitiesFor } from "../auth/organization-policy.js";
import { resolveRouteTenant } from "../projects/access.js";
import { ProjectCommandError } from "../projects/command-error.js";
import type { AlertDestination, TriggerAlertSetting } from "./destination.js";
import { alertErrorMessage } from "./notifier.js";
import type { SendAlert } from "./send.js";

export interface AlertConnection {
  id: string;
  type: "slack" | "discord";
  label: string;
}

export interface AlertSettingsView {
  destination: AlertDestination | null;
  connections: AlertConnection[];
  lastFailure: { at: string; message: string } | null;
  /** Permission waits are read from the run timeline, which a Hub may not record. */
  permissionAlerts: boolean;
}

export class AlertDashboard {
  constructor(
    private readonly options: {
      database: Database;
      auth: AuthServer;
      send: SendAlert;
      permissionAlerts: boolean;
      now?: () => Date;
    },
  ) {}

  async settings(request: Request, organizationSlug: string): Promise<AlertSettingsView> {
    const { organization } = await this.manage(request, organizationSlug);
    const { database } = this.options;
    const [destination, connections, failure] = await Promise.all([
      database.alerts.readDestination(organization.id),
      this.connections(organization.id),
      database.alerts.lastFailure(organization.id),
    ]);
    return {
      destination: destination ?? null,
      connections,
      lastFailure:
        failure === undefined ? null : { at: failure.at.toISOString(), message: failure.message },
      permissionAlerts: this.options.permissionAlerts,
    };
  }

  async saveSettings(
    request: Request,
    organizationSlug: string,
    destination: AlertDestination | null,
  ): Promise<void> {
    const { organization } = await this.manage(request, organizationSlug);
    await this.options.database.alerts.saveDestination(
      organization.id,
      destination ?? undefined,
      this.now(),
    );
  }

  async triggerSetting(
    request: Request,
    organizationSlug: string,
    triggerId: string,
  ): Promise<{ setting: TriggerAlertSetting; connections: AlertConnection[] }> {
    const { organization } = await this.manage(request, organizationSlug);
    const [setting, connections] = await Promise.all([
      this.options.database.alerts.readTriggerSetting(organization.id, triggerId),
      this.connections(organization.id),
    ]);
    return { setting, connections };
  }

  async saveTriggerSetting(
    request: Request,
    organizationSlug: string,
    triggerId: string,
    setting: TriggerAlertSetting,
  ): Promise<void> {
    const { organization } = await this.manage(request, organizationSlug);
    await this.options.database.alerts.saveTriggerSetting(
      organization.id,
      triggerId,
      setting,
      this.now(),
    );
  }

  /** Sends now, so a wrong channel or address shows before a run fails. */
  async sendTest(
    request: Request,
    organizationSlug: string,
    destination: AlertDestination,
  ): Promise<{ sent: true } | { sent: false; reason: string }> {
    const { organization } = await this.manage(request, organizationSlug);
    try {
      await this.options.send({
        organizationId: organization.id,
        destination,
        subject: { kind: "test", organizationName: organization.name },
        message: { text: `Test alert from Paseo Hub (${organization.name})`, url: undefined },
      });
      return { sent: true };
    } catch (error) {
      return { sent: false, reason: alertErrorMessage(error) };
    }
  }

  private async manage(request: Request, organizationSlug: string) {
    const { tenant } = await resolveRouteTenant(this.options.auth, this.options.database, request, {
      organizationSlug,
    });
    if (!capabilitiesFor(tenant.membership.role).manageResources) {
      throw new ProjectCommandError("forbidden");
    }
    return tenant;
  }

  private async connections(organizationId: string): Promise<AlertConnection[]> {
    const usage = await this.options.database.organizationConnectionUsage(organizationId);
    return (["slack", "discord"] as const).flatMap((type) =>
      usage[type]
        .filter((connection) => connection.organizationId === organizationId)
        .map((connection) => ({ id: connection.id, type, label: connection.slug })),
    );
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}
