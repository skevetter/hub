import { z } from "zod";
import type { AgentUsageReport, UsageReading } from "../usage-meter.js";

const count = z.number().nonnegative().optional().catch(undefined);
const ReportSchema = z
  .object({
    inputTokens: count,
    cachedInputTokens: count,
    outputTokens: count,
    totalCostUsd: count,
  })
  .optional()
  .catch(undefined);

const StreamUsageSchema = z.object({
  agentId: z.string(),
  event: z.object({
    type: z.enum([
      "turn_started",
      "usage_updated",
      "turn_completed",
      "turn_failed",
      "turn_canceled",
    ]),
    provider: z.string(),
    usage: ReportSchema,
  }),
});

const SnapshotUsageSchema = z.object({ lastUsage: ReportSchema });

/** The usage an `agent_stream` frame carries, if it says anything about a turn. */
export function streamUsage(
  payload: unknown,
): { agentId: string; reading: UsageReading } | undefined {
  const parsed = StreamUsageSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const { agentId, event } = parsed.data;
  const { provider, usage } = event;
  if (event.type === "turn_started") return { agentId, reading: { kind: "turn_started" } };
  const kind = event.type === "usage_updated" ? "usage_updated" : "turn_ended";
  return { agentId, reading: { kind, provider, usage } };
}

export function snapshotUsage(agent: unknown): AgentUsageReport | undefined {
  const parsed = SnapshotUsageSchema.safeParse(agent);
  return parsed.success ? parsed.data.lastUsage : undefined;
}
