import type { z } from "zod";
import type { Database, ProviderEventReceiptSummary, TriggerRunRecord } from "../db/types.js";
import { isQueuedRun } from "../triggers/run-queue.js";
import { activityRunDetailView, readActivityExecutions } from "../projects/activity-run-view.js";
import type {
  ListRunsQuerySchema,
  RunDetailSchema,
  RunSummarySchema,
} from "../public-api/contracts.js";
import { decodeActivityCursor, encodeActivityCursor } from "../triggers/activity-cursor.js";
import type { PublicAuthorization } from "./types.js";

export type ListRunsQuery = z.infer<typeof ListRunsQuerySchema>;
export type PublicRunSummary = z.infer<typeof RunSummarySchema>;
export type PublicRunDetail = z.infer<typeof RunDetailSchema>;

export type ListRunsResult =
  | { status: "listed"; runs: PublicRunSummary[]; nextCursor: string | null }
  | { status: "invalid_cursor" }
  | { status: "infrastructure_unavailable" };

export type ReadRunResult =
  | { status: "found"; run: PublicRunDetail }
  | { status: "run_not_found" }
  | { status: "infrastructure_unavailable" };

export interface RunReads {
  list(access: PublicAuthorization, query: ListRunsQuery): Promise<ListRunsResult>;
  read(access: PublicAuthorization, runId: string): Promise<ReadRunResult>;
}

/**
 * Every credential that reaches these reads belongs to someone who can manage the organization's
 * triggers, so runs carry full script output and failure text. A key restricted to some triggers
 * reads only their runs.
 */
export function createRunReads(database: Database): RunReads {
  return {
    async list(access, query) {
      const cursorScope = `api-runs:${access.organizationId}`;
      const position = decodeActivityCursor(query.cursor, cursorScope);
      if (query.cursor !== undefined && position === undefined) return { status: "invalid_cursor" };
      const triggerNames = readableTriggerNames(access, query.trigger);
      const page = await database.listOrganizationActivityPage(access.organizationId, "all", {
        limit: query.limit,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.since === undefined ? {} : { createdSince: new Date(query.since) }),
        ...(query.until === undefined ? {} : { createdBefore: new Date(query.until) }),
        ...(triggerNames === undefined ? {} : { triggerNames }),
        ...(position === undefined ? {} : { position }),
      });
      return {
        status: "listed",
        runs: page.records.map(({ run, receipt }) => runSummary(run, receipt)),
        nextCursor:
          page.older === null ? null : encodeActivityCursor("before", page.older, cursorScope),
      };
    },

    async read(access, runId) {
      const read = await readActivityExecutions(database, () =>
        database.findOrganizationActivityRun(access.organizationId, runId),
      );
      if (read === undefined || !canRead(access, read.activity.run.configuredTriggerName))
        return { status: "run_not_found" };
      const { activity, executions } = read;
      const detail = activityRunDetailView(activity, executions);
      return {
        status: "found",
        run: {
          ...runSummary(activity.run, activity.receipt),
          prompt: detail.run.prompt,
          failureReason: detail.run.failureReason,
          steps: detail.steps.map((step) => ({
            id: step.stepId,
            ordinal: step.ordinal,
            status: step.status,
            startedAt: step.startedAt,
            completedAt: step.completedAt,
            output: step.output,
            outputExpired: step.outputExpired ?? false,
            failureReason: step.failureReason,
          })),
        },
      };
    },
  };
}

export function canRead(access: PublicAuthorization, triggerName: string): boolean {
  return access.allowedTriggers?.includes(triggerName) ?? true;
}

function readableTriggerNames(
  access: PublicAuthorization,
  requested: string | undefined,
): readonly string[] | undefined {
  if (requested === undefined) return access.allowedTriggers ?? undefined;
  return canRead(access, requested) ? [requested] : [];
}

function runSummary(run: TriggerRunRecord, receipt: ProviderEventReceiptSummary): PublicRunSummary {
  return {
    id: run.id,
    trigger: run.configuredTriggerName,
    provider: receipt.provider,
    source: receipt.source,
    repo: run.payloadExpiredAt == null ? receipt.repo : (run.payloadSummary?.repository ?? null),
    status: run.status,
    queued: isQueuedRun(run),
    createdAt: run.createdAt.toISOString(),
    completedAt: run.completedAt?.toISOString() ?? null,
    payloadExpiredAt: run.payloadExpiredAt?.toISOString() ?? null,
  };
}
