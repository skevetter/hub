import { z } from "zod";

/** Kept in the output of a step which cannot be sent because every daemon it may use is offline. */
const markSchema = z.object({
  /** In order of preference. */
  daemon_offline: z.object({ daemons: z.array(z.string()).min(1) }),
});

export type DaemonOfflineMark = z.infer<typeof markSchema>["daemon_offline"];

export function readOfflineMark(output: unknown): DaemonOfflineMark | undefined {
  const parsed = markSchema.safeParse(output);
  return parsed.success ? parsed.data.daemon_offline : undefined;
}

const OFFLINE_REASON = /^daemon .+ was offline until the deadline$/u;

export function offlineReason(daemon: string): string {
  return `daemon ${daemon} was offline until the deadline`;
}

export function isOfflineReason(reason: string): boolean {
  return OFFLINE_REASON.test(reason);
}
