import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { respondOk, type Result } from "../contract/respond.js";
import { respondWithFailure } from "../failures/index.js";
import { getApplication } from "../server/runtime.js";
import type { TriggerLimitStatus } from "./status.js";

const scopeSchema = z.object({
  organizationSlug: z.string().trim().min(1).max(100),
  triggerId: z.uuid(),
});

async function triggerDashboard() {
  const dashboard = (await getApplication()).triggerDashboard;
  if (dashboard == null) throw new Error("trigger dashboard unavailable");
  return dashboard;
}

function context(operation: string, organizationSlug: string) {
  return { operation, component: "limits", organizationSlug } as const;
}

export const triggerLimits = createServerFn({ method: "GET" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<TriggerLimitStatus | null>> => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = await triggerDashboard();
      return respondOk(await dashboard.limits(getRequest(), data.organizationSlug, data.triggerId));
    } catch (error) {
      return respondWithFailure(error, context("limits.read", data.organizationSlug), {
        fallback: "Hub couldn't load this trigger's limits.",
      });
    }
  });

export const resumePausedTrigger = createServerFn({ method: "POST" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await triggerDashboard();
      await dashboard.resume(getRequest(), data.organizationSlug, data.triggerId);
      return respondOk(null);
    } catch (error) {
      return respondWithFailure(error, context("limits.resume", data.organizationSlug), {
        fallback: "Hub couldn't resume this trigger.",
      });
    }
  });
