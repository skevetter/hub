import { z } from "zod";
import { githubReplyTarget } from "../triggers/github/reply.js";

/**
 * Reads from a run's stored context where Hub would send something, and whether it would send a
 * reaction or a failure report at all.
 */
const SourceContextSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("github"),
    target: z.object({ repository: z.string() }),
    reactionSubject: z.unknown().optional(),
    reportOnFailure: z.boolean().optional(),
  }),
  z.object({ provider: z.literal("slack") }),
  z.object({ provider: z.literal("discord") }),
  z.object({ provider: z.literal("linear") }),
]);

const ChannelSchema = z.object({
  channelId: z.string().optional(),
  target: z.object({ channelId: z.string() }).optional(),
});

/** Plain words for the place a reply to this context goes. */
export function sourceDestination(context: unknown): string {
  const parsed = SourceContextSchema.safeParse(context);
  if (!parsed.success) return "The source of the event";
  const source = parsed.data;
  if (source.provider === "linear") return "The Linear issue";
  if (source.provider === "github") return githubDestination(context, source.target.repository);
  return chatDestination(context, source.provider === "slack" ? "Slack" : "Discord");
}

function githubDestination(context: unknown, repository: string): string {
  const target = githubReplyTarget(context);
  if (target === null) return repository;
  return "issueNumber" in target
    ? `${repository}#${target.issueNumber}`
    : `${repository} commit ${target.commitSha.slice(0, 7)}`;
}

function chatDestination(context: unknown, name: "Slack" | "Discord"): string {
  const channel = ChannelSchema.safeParse(context);
  if (!channel.success) return `The ${name} thread`;
  const channelId = channel.data.channelId ?? channel.data.target?.channelId;
  return channelId === undefined ? `The ${name} thread` : `${name} channel ${channelId}`;
}

export type ReactionPhase = "accepted" | "started" | "succeeded" | "failed";

/** What Hub's reaction hook for this phase would have put on the source; null when nothing. */
export function heldReaction(
  context: unknown,
  phase: ReactionPhase,
  reason?: string,
): string | null {
  const parsed = SourceContextSchema.safeParse(context);
  if (!parsed.success) return null;
  const source = parsed.data;
  if (source.provider === "linear") return null;
  const failure = reason === undefined ? "" : ` (${reason})`;
  if (source.provider === "github") {
    // GitHub has no reaction for a started run, and no subject to react to on some events.
    if (phase === "started" || source.reactionSubject == null) return null;
    const emoji = { accepted: "👀", succeeded: "👍", failed: "👎" }[phase];
    return `${emoji} reaction${phase === "failed" ? failure : ""}`;
  }
  const emoji = { accepted: "👀", started: "⏳", succeeded: "✅", failed: "❌" }[phase];
  return phase === "failed"
    ? `${emoji} reaction and a message saying the run failed${failure}`
    : `${emoji} reaction`;
}

export function wantsFailureReport(context: unknown): boolean {
  const parsed = SourceContextSchema.safeParse(context);
  return (
    parsed.success &&
    parsed.data.provider === "github" &&
    parsed.data.reportOnFailure === true &&
    githubReplyTarget(context) !== null
  );
}
