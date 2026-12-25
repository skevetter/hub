import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { respondError, respondOk, type Result } from "../contract/respond.js";
import { respondWithFailure } from "../failures/index.js";
import { getApplication } from "../server/runtime.js";
import {
  alertDestinationSchema,
  triggerAlertSettingSchema,
  type TriggerAlertSetting,
} from "./destination.js";
import type { AlertConnection, AlertSettingsView } from "./dashboard.js";
import { summarySettingsSchema } from "./summary.js";

const scopeSchema = z.object({ organizationSlug: z.string().trim().min(1).max(100) });
const triggerScopeSchema = scopeSchema.extend({ triggerId: z.uuid() });

async function alertDashboard() {
  const dashboard = (await getApplication()).alertDashboard;
  if (dashboard == null) throw new Error("alert dashboard unavailable");
  return dashboard;
}

function failure(error: unknown, operation: string, organizationSlug: string, fallback: string) {
  return respondWithFailure(
    error,
    { operation, component: "alerts", organizationSlug },
    { fallback },
  );
}

export const alertSettings = createServerFn({ method: "GET" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<AlertSettingsView>> => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = await alertDashboard();
      return respondOk(await dashboard.settings(getRequest(), data.organizationSlug));
    } catch (error) {
      return failure(
        error,
        "alerts.read",
        data.organizationSlug,
        "Hub couldn't load the alert settings.",
      );
    }
  });

export const saveAlertSettings = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ destination: alertDestinationSchema.nullable() }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await alertDashboard();
      await dashboard.saveSettings(getRequest(), data.organizationSlug, data.destination);
      return respondOk(null);
    } catch (error) {
      return failure(
        error,
        "alerts.save",
        data.organizationSlug,
        "Hub couldn't save the alert settings.",
      );
    }
  });

export const sendTestAlert = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ destination: alertDestinationSchema }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await alertDashboard();
      const result = await dashboard.sendTest(
        getRequest(),
        data.organizationSlug,
        data.destination,
      );
      return result.sent ? respondOk(null) : respondError({ message: result.reason });
    } catch (error) {
      return failure(
        error,
        "alerts.test",
        data.organizationSlug,
        "Hub couldn't send the test alert.",
      );
    }
  });

export const saveSummarySettings = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ summary: summarySettingsSchema }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await alertDashboard();
      const saved = await dashboard.saveSummary(getRequest(), data.organizationSlug, data.summary);
      return saved ? respondOk(null) : respondError({ message: "Turn alerts on first." });
    } catch (error) {
      return failure(
        error,
        "alerts.summary.save",
        data.organizationSlug,
        "Hub couldn't save the daily summary.",
      );
    }
  });

export const sendSummaryNow = createServerFn({ method: "POST" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await alertDashboard();
      const result = await dashboard.sendSummary(getRequest(), data.organizationSlug);
      return result.sent ? respondOk(null) : respondError({ message: result.reason });
    } catch (error) {
      return failure(
        error,
        "alerts.summary.send",
        data.organizationSlug,
        "Hub couldn't send the summary.",
      );
    }
  });

export const triggerAlertSetting = createServerFn({ method: "GET" })
  .validator(triggerScopeSchema)
  .handler(
    async ({
      data,
    }): Promise<Result<{ setting: TriggerAlertSetting; connections: AlertConnection[] }>> => {
      setResponseHeader("cache-control", "private, no-store");
      try {
        const dashboard = await alertDashboard();
        return respondOk(
          await dashboard.triggerSetting(getRequest(), data.organizationSlug, data.triggerId),
        );
      } catch (error) {
        return failure(
          error,
          "alerts.trigger.read",
          data.organizationSlug,
          "Hub couldn't load this trigger's alerts.",
        );
      }
    },
  );

export const saveTriggerAlertSetting = createServerFn({ method: "POST" })
  .validator(triggerScopeSchema.extend({ setting: triggerAlertSettingSchema }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await alertDashboard();
      await dashboard.saveTriggerSetting(
        getRequest(),
        data.organizationSlug,
        data.triggerId,
        data.setting,
      );
      return respondOk(null);
    } catch (error) {
      return failure(
        error,
        "alerts.trigger.save",
        data.organizationSlug,
        "Hub couldn't save this trigger's alerts.",
      );
    }
  });
