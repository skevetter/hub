import { z } from "zod";

/** Kept in the output of an agent step which is waiting for room on a daemon. */
const markSchema = z.object({
  daemon_wait: z.object({
    /** Every daemon which would do, so that younger runs leave them alone. */
    daemons: z.array(z.string()),
    /** The conversation the step continues; its running agent is one it need not add. */
    agent_key: z.string().nullable(),
    daemon: z.string(),
    agents: z.number(),
    limit: z.number(),
  }),
});

export type DaemonWaitMark = z.infer<typeof markSchema>["daemon_wait"];

export function readDaemonWaitMark(output: unknown): DaemonWaitMark | undefined {
  const parsed = markSchema.safeParse(output);
  return parsed.success ? parsed.data.daemon_wait : undefined;
}

const NO_ROOM_PREFIX = "No room on ";

export function noRoomReason(daemon: string): string {
  return `${NO_ROOM_PREFIX}${daemon} before the deadline`;
}

export function isNoRoomReason(reason: string): boolean {
  return reason.startsWith(NO_ROOM_PREFIX);
}
