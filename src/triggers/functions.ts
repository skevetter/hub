import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader, setResponseStatus } from "@tanstack/react-start/server";
import { z } from "zod";
import { respondError, respondOk, type Result } from "../contract/respond.js";
import { logger } from "../logger.js";
import { classifyFailure, respondWithFailure } from "../failures/index.js";
import { respondRefusing } from "./refusal.js";
import type { BrowserStopResult } from "./run-stop.js";
import type { RerunCheck, RerunResult } from "../reruns/rerun.js";
import type { TestEventList, TurnedAwayList, TestResult } from "../test-runs/service.js";
import { getApplication } from "../server/runtime.js";
import { PAGE_SIZES } from "../components/app/page-size.js";
import { activityFiltersSchema, droppedActivityFiltersSchema } from "./activity-query.js";
import { triggerSearchSchema } from "./trigger-query.js";
import type { TriggerDashboard } from "./dashboard.js";
import type { TriggerStepsView } from "./step-view.js";
import { isTenantRouteNotFoundError } from "../projects/access.js";

import type { RunDetailSnapshot, RunEventPage } from "./run-events.js";
import {
  TRIGGER_BULK_ACTIONS,
  TRIGGER_BULK_LIMIT,
  type TriggerBulkResult,
} from "./bulk-contract.js";
import { TriggerChangedError, type TriggerHistoryPage } from "./history.js";
const scopeSchema = z.object({ organizationSlug: z.string().trim().min(1).max(100) });
const saveSchema = scopeSchema.extend({
  triggerId: z.uuid().optional(),
  yaml: z.string().min(1),
});

const runScopeSchema = scopeSchema.extend({ runId: z.uuid() });

export const slackPickerChoices = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend({ connectionId: z.uuid() }))
  .handler(async ({ data }) => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.slackPickerChoices(getRequest(), data.organizationSlug, data.connectionId),
      );
    } catch (error) {
      return respondWithFailure(
        error,
        triggerContext("trigger.slack-picker", data.organizationSlug),
        {
          fallback: "Hub couldn't load Slack choices.",
        },
      );
    }
  });

export const runDetailSnapshot = createServerFn({ method: "GET" })
  .validator(runScopeSchema)
  .handler(async ({ data }): Promise<Result<RunDetailSnapshot | null>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.runDetail(getRequest(), data.organizationSlug, data.runId));
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.detail", data.organizationSlug), {
        fallback: "Hub couldn't load this run.",
      });
    }
  });

export const stopRun = createServerFn({ method: "POST" })
  .validator(
    runScopeSchema.extend({
      confirmedPeerCount: z.number().int().nonnegative(),
      retryAttemptId: z.uuid().optional(),
    }),
  )
  .handler(async ({ data }): Promise<Result<BrowserStopResult>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const result = await dashboard.stopRun({
        request: getRequest(),
        organizationSlug: data.organizationSlug,
        runId: data.runId,
        confirmedPeerCount: data.confirmedPeerCount,
        retryAttemptId: data.retryAttemptId,
      });
      if (result.status === "stopped") return respondOk(result);
      if (result.status === "conflict") {
        setResponseStatus(409);
        return respondOk(result);
      }
      setResponseStatus(result.status === "forbidden" ? 403 : 404);
      return respondError({
        message:
          result.status === "forbidden"
            ? "You don't have permission to stop this run."
            : "This run is unavailable.",
      });
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.stop", data.organizationSlug), {
        fallback: "Hub couldn't stop this run.",
      });
    }
  });

export const decideRunStep = createServerFn({ method: "POST" })
  .validator(
    runScopeSchema.extend({
      stepId: z.string().min(1),
      decision: z.enum(["approved", "rejected"]),
    }),
  )
  .handler(async ({ data }): Promise<Result<{ decided: true }>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const result = await dashboard.decideStep(getRequest(), data);
      if (result.status === "succeeded" || result.status === "failed") {
        return respondOk({ decided: true });
      }
      const refusal = DECISION_REFUSALS[result.status];
      setResponseStatus(refusal.status);
      return respondError({ message: refusal.message });
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.decide", data.organizationSlug), {
        fallback: "Hub couldn't record your answer.",
      });
    }
  });

export const rerunCheck = createServerFn({ method: "GET" })
  .validator(runScopeSchema)
  .handler(async ({ data }): Promise<Result<RerunCheck>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.checkRerun(getRequest(), data.organizationSlug, data.runId));
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.rerun.check", data.organizationSlug), {
        fallback: "Hub couldn't check whether this run can run again.",
      });
    }
  });

const DECISION_REFUSALS = {
  forbidden: { status: 403, message: "You don't have permission to answer for this run." },
  run_not_found: { status: 404, message: "This run is unavailable." },
  step_not_waiting: {
    status: 409,
    message: "This step is no longer waiting. Someone may have answered it already.",
  },
} as const;

export const rerunRun = createServerFn({ method: "POST" })
  .validator(runScopeSchema.extend({ requestKey: z.uuid() }))
  .handler(async ({ data }): Promise<Result<RerunResult>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.rerun(getRequest(), data));
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.rerun", data.organizationSlug), {
        fallback: "Hub couldn't run this again.",
      });
    }
  });

const testScopeSchema = scopeSchema.extend({ triggerId: z.uuid() });

export const triggerTestEvents = createServerFn({ method: "GET" })
  .validator(testScopeSchema)
  .handler(async ({ data }): Promise<Result<TestEventList>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const request = getRequest();
      return respondOk(await dashboard.testEvents(request, data.organizationSlug, data.triggerId));
    } catch (error) {
      return respondWithFailure(
        error,
        triggerContext("trigger.test.events", data.organizationSlug),
        {
          fallback: "Hub couldn't list the events for this test.",
        },
      );
    }
  });

export const triggerTurnedAwayEvents = createServerFn({ method: "GET" })
  .validator(testScopeSchema)
  .handler(async ({ data }): Promise<Result<TurnedAwayList>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.turnedAwayEvents(getRequest(), data.organizationSlug, data.triggerId),
      );
    } catch (error) {
      return respondWithFailure(
        error,
        triggerContext("trigger.turned_away", data.organizationSlug),
        { fallback: "Hub couldn't check which events were turned away." },
      );
    }
  });

export const startTriggerTest = createServerFn({ method: "POST" })
  .validator(
    testScopeSchema.extend({
      receiptId: z.uuid().optional(),
      postReplies: z.boolean(),
      requestKey: z.uuid(),
    }),
  )
  .handler(async ({ data }): Promise<Result<TestResult>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.startTest(getRequest(), data));
    } catch (error) {
      return respondWithFailure(
        error,
        triggerContext("trigger.test.start", data.organizationSlug),
        {
          fallback: "Hub couldn't start the test.",
        },
      );
    }
  });

export const runManualTrigger = createServerFn({ method: "POST" })
  .validator(
    scopeSchema.extend({
      triggerId: z.uuid(),
      deliveryKey: z.uuid(),
      input: z.unknown().optional(),
    }),
  )
  .handler(async ({ data }) => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) return manualRunError("infrastructure_unavailable");
      const result = await dashboard.runManualTrigger(getRequest(), data);
      if (result.status === "dispatched") return respondOk({ runId: result.triggerRunId });
      if (result.status === "actor_forbidden" && result.reason === "unverified_email")
        return manualRunError(
          "actor_forbidden",
          undefined,
          "Your email isn't verified, so Hub can't start this run.",
        );
      logger.info(
        { operation: "run.manual", triggerId: data.triggerId, refusal: result.status },
        "Run now refused",
      );
      return refusedRunError(result);
    } catch (error) {
      if (isTenantRouteNotFoundError(error)) return manualRunError("trigger_not_found");
      const failure = classifyFailure(error);
      if (failure === "authentication") return manualRunError("unauthenticated");
      if (failure === "forbidden") return manualRunError("forbidden");
      setResponseStatus(500);
      return respondWithFailure(error, triggerContext("run.manual", data.organizationSlug), {
        fallback: "Hub couldn't start this run.",
      });
    }
  });

type ManualRunAnswer = Awaited<ReturnType<TriggerDashboard["runManualTrigger"]>>;

const manualRunErrors = {
  project_not_found: [404, "This trigger is unavailable."],
  configuration_not_found: [404, "This trigger is unavailable."],
  trigger_not_found: [404, "This trigger is unavailable."],
  unauthenticated: [401, "Sign in to start this trigger."],
  forbidden: [403, "This request cannot start a run."],
  actor_forbidden: [403, "This trigger doesn't allow your account."],
  key_actor_required: [
    403,
    "This trigger runs a script. Only an owner or admin it names by email can run it here.",
  ],
  invalid_input: [422, "Check the trigger inputs and try again."],
  expected_configuration_not_current: [409, "This trigger changed. Refresh and try again."],
  skipped: [409, "This trigger is busy, so Hub recorded the run as skipped."],
  dispatch_conflict: [
    409,
    "Hub didn't start a run for this request. Check Recent runs before you try again.",
  ],
  daemon_offline: [409, "The selected daemon is offline."],
  infrastructure_unavailable: [503, "Run now is unavailable."],
} as const;

function manualRunError(
  code: keyof typeof manualRunErrors,
  issues?: readonly { path: readonly (string | number)[]; message: string }[],
  messageOverride?: string,
) {
  const [status, defaultMessage] = manualRunErrors[code];
  const message = messageOverride ?? defaultMessage;
  setResponseStatus(status);
  return {
    ...respondError({ message }),
    error: { code, message, ...(issues === undefined ? {} : { issues }) },
  };
}

function refusedRunError(result: Exclude<ManualRunAnswer, { status: "dispatched" }>) {
  if (result.status === "skipped") return skippedRunError(result.reason, result.triggerRunId);
  if (result.status === "invalid_input") return invalidRunError(result.issues, result.triggerRunId);
  return manualRunError(result.status);
}

/** Nothing was wrong with the request: say the run was skipped, and link its record. */
function skippedRunError(reason: string, runId: string) {
  const refusal = manualRunError("skipped", undefined, reason);
  return { ...refusal, error: { ...refusal.error, runId } };
}

/** Says why in the refusal's own words, and names the run Hub recorded for it, if any. */
function invalidRunError(
  issues: readonly { path: readonly (string | number)[]; message: string }[],
  runId: string | undefined,
) {
  const reason = issues.map(({ message }) => message).join("; ");
  const refusal = manualRunError("invalid_input", issues, reason === "" ? undefined : reason);
  return { ...refusal, error: { ...refusal.error, ...(runId === undefined ? {} : { runId }) } };
}

export const runEventsSnapshot = createServerFn({ method: "GET" })
  .validator(runScopeSchema.extend({ after: z.number().int().nonnegative() }))
  .handler(async ({ data }): Promise<Result<RunEventPage | null>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.runEvents(getRequest(), data.organizationSlug, data.runId, data.after),
      );
    } catch (error) {
      return respondWithFailure(error, triggerContext("run.events", data.organizationSlug), {
        fallback: "Hub couldn't load this run.",
      });
    }
  });

export const triggerSnapshot = createServerFn({ method: "GET" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<TriggerSnapshot>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.snapshot(getRequest(), data.organizationSlug));
    } catch (error) {
      return respondWithFailure(error, triggerContext("trigger.list", data.organizationSlug), {
        fallback: "Hub couldn't load this organization's triggers. Reload the page.",
      });
    }
  });

export const triggerListPage = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend(triggerSearchSchema.shape))
  .handler(async ({ data: { organizationSlug, ...search } }): Promise<Result<TriggerListPage>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(await dashboard.triggerPage(getRequest(), organizationSlug, search));
    } catch (error) {
      return respondWithFailure(error, triggerContext("trigger.list", organizationSlug), {
        fallback: "Hub couldn't load this organization's triggers. Reload the page.",
      });
    }
  });

export const triggerReadSnapshot = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend({ triggerId: z.string() }))
  .handler(async ({ data }): Promise<Result<TriggerSnapshot>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.readSnapshot(getRequest(), data.organizationSlug, data.triggerId),
      );
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.read", data.organizationSlug), {
        fallback: "Hub couldn't load this trigger. Reload the page.",
      });
    }
  });

export const triggerEditorSnapshot = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend({ triggerId: z.string() }))
  .handler(async ({ data }): Promise<Result<TriggerSnapshot>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.editorSnapshot(getRequest(), data.organizationSlug, data.triggerId),
      );
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.editor", data.organizationSlug), {
        fallback: "Hub couldn't load this trigger. Reload the page.",
      });
    }
  });

export const triggerSteps = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend({ triggerId: z.string(), redacted: z.boolean().optional() }))
  .handler(async ({ data }): Promise<Result<TriggerStepsView | null>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk(
        await dashboard.triggerSteps(getRequest(), data.organizationSlug, data.triggerId, {
          redacted: data.redacted === true,
        }),
      );
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.steps", data.organizationSlug), {
        fallback: "Hub couldn't load this trigger's steps.",
      });
    }
  });

const activityPageSchema = scopeSchema.extend(activityFiltersSchema.shape).extend({
  limit: z.number().int().min(1).max(PAGE_SIZES[3]).optional(),
  cursor: z.string().optional(),
});

export const triggerActivityPage = createServerFn({ method: "GET" })
  .validator(activityPageSchema)
  .handler(
    async ({ data: { organizationSlug, ...input } }): Promise<Result<TriggerActivityPage>> => {
      try {
        const dashboard = (await getApplication()).triggerDashboard;
        if (dashboard == null) throw new Error("trigger dashboard unavailable");
        return respondOk(await dashboard.activityPage(getRequest(), organizationSlug, input));
      } catch (error) {
        return respondWithFailure(error, triggerContext("activity.list", organizationSlug), {
          fallback: "Hub couldn't load trigger activity.",
        });
      }
    },
  );

export const droppedActivityPage = createServerFn({ method: "GET" })
  .validator(
    scopeSchema.extend(droppedActivityFiltersSchema.shape).extend({
      limit: z.number().int().min(1).max(PAGE_SIZES[3]).optional(),
      cursor: z.string().optional(),
    }),
  )
  .handler(
    async ({ data: { organizationSlug, ...input } }): Promise<Result<DroppedActivityPage>> => {
      try {
        const dashboard = (await getApplication()).triggerDashboard;
        if (dashboard == null) throw new Error("trigger dashboard unavailable");
        return respondOk(
          await dashboard.droppedActivityPage(getRequest(), organizationSlug, input),
        );
      } catch (error) {
        return respondWithFailure(error, triggerContext("activity.dropped", organizationSlug), {
          fallback: "Hub couldn't load dropped events.",
        });
      }
    },
  );

export const saveTrigger = createServerFn({ method: "POST" })
  .validator(saveSchema)
  .handler(async ({ data }): Promise<Result<{ state: "complete"; warnings?: string[] }>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const { warnings } = await dashboard.save(getRequest(), data.organizationSlug, {
        ...(data.triggerId === undefined ? {} : { triggerId: data.triggerId }),
        yaml: data.yaml,
      });
      return respondOk({
        state: "complete",
        ...(warnings === undefined ? {} : { warnings: [...warnings] }),
      });
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.save", data.organizationSlug), {
        fallback: error instanceof Error ? error.message : "Hub couldn't save this trigger.",
        forbidden: "You don't have permission to manage triggers.",
        validation: error instanceof Error ? error.message : "This trigger is invalid.",
        conflict: "A trigger with this name already exists.",
      });
    }
  });

const historyScopeSchema = scopeSchema.extend({ triggerId: z.uuid() });

export const triggerHistory = createServerFn({ method: "GET" })
  .validator(historyScopeSchema.extend({ before: z.number().int().positive().optional() }))
  .handler(async ({ data }): Promise<Result<TriggerHistoryPage>> => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const { organizationSlug, triggerId, before } = data;
      return respondOk(await dashboard.history(getRequest(), organizationSlug, triggerId, before));
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.history", data.organizationSlug), {
        fallback: "Hub couldn't load this trigger's history.",
        forbidden: "You don't have permission to manage triggers.",
      });
    }
  });

export const restoreTrigger = createServerFn({ method: "POST" })
  .validator(
    historyScopeSchema.extend({
      version: z.number().int().positive(),
      activeRevisionId: z.uuid(),
    }),
  )
  .handler(async ({ data }): Promise<Result<{ state: "complete" }>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      await dashboard.restore(getRequest(), data.organizationSlug, data);
      return respondOk({ state: "complete" });
    } catch (error) {
      const message = error instanceof Error ? error.message : undefined;
      return respondRefusing(error, triggerContext("trigger.restore", data.organizationSlug), {
        fallback: message ?? "Hub couldn't restore this version.",
        forbidden: "You don't have permission to manage triggers.",
        validation: message ?? "This version is no longer valid.",
        conflict:
          error instanceof TriggerChangedError
            ? error.message
            : "A trigger with this name already exists.",
      });
    }
  });

export const unstartedRunCount = createServerFn({ method: "GET" })
  .validator(scopeSchema.extend({ triggerIds: z.array(z.uuid()).max(TRIGGER_BULK_LIMIT) }))
  .handler(async ({ data }): Promise<Result<{ count: number }>> => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      const { organizationSlug, triggerIds } = data;
      return respondOk({
        count: await dashboard.unstartedRunCount(getRequest(), organizationSlug, triggerIds),
      });
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.unstarted", data.organizationSlug), {
        fallback: "Hub couldn't count this trigger's waiting runs.",
        forbidden: "You don't have permission to manage triggers.",
      });
    }
  });

export const deleteTrigger = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ triggerId: z.uuid() }))
  .handler(async ({ data }): Promise<Result<{ state: "complete" }>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      await dashboard.delete(getRequest(), data.organizationSlug, data.triggerId);
      return respondOk({ state: "complete" });
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.delete", data.organizationSlug), {
        fallback: "Hub couldn't delete this trigger.",
        forbidden: "You don't have permission to manage triggers.",
      });
    }
  });

export const bulkTriggers = createServerFn({ method: "POST" })
  .validator(
    scopeSchema.extend({
      action: z.enum(TRIGGER_BULK_ACTIONS),
      ids: z.array(z.uuid()).min(1).max(TRIGGER_BULK_LIMIT),
    }),
  )
  .handler(async ({ data }): Promise<Result<{ results: TriggerBulkResult[] }>> => {
    try {
      const dashboard = (await getApplication()).triggerDashboard;
      if (dashboard == null) throw new Error("trigger dashboard unavailable");
      return respondOk({
        results: await dashboard.bulk(getRequest(), data.organizationSlug, data),
      });
    } catch (error) {
      return respondRefusing(error, triggerContext("trigger.bulk", data.organizationSlug), {
        fallback: "Hub couldn't change these triggers.",
        forbidden: "You don't have permission to manage triggers.",
      });
    }
  });

export type TriggerSnapshot = Awaited<ReturnType<TriggerDashboard["snapshot"]>>;
export type TriggerListPage = Awaited<ReturnType<TriggerDashboard["triggerPage"]>>;
export type DroppedActivityPage = Awaited<ReturnType<TriggerDashboard["droppedActivityPage"]>>;
export type TriggerActivityPage = Awaited<ReturnType<TriggerDashboard["activityPage"]>>;

function triggerContext(operation: string, organizationSlug: string) {
  return { operation, component: "triggers", organizationSlug } as const;
}
