import type { AcceptedTriggerRunRecord, Database } from "../db/types.js";
import { heldReaction, sourceDestination, type ReactionPhase } from "./source.js";

/** Records the reaction a held run's source would have been given. */
export async function recordHeldReaction(
  database: Database,
  run: AcceptedTriggerRunRecord,
  phase: ReactionPhase,
  reason?: string,
): Promise<void> {
  const body = heldReaction(run.triggerContext, phase, reason);
  if (body === null) return;
  await database.heldReplies.record({
    organizationId: run.organizationId,
    runId: run.id,
    kind: "reaction",
    dedupeKey: `reaction:${phase}`,
    destination: sourceDestination(run.triggerContext),
    body,
  });
}

/** Keeps a reply the agent sent through its reply tool; false when this run sends its replies. */
export async function holdAgentReply(
  database: Database,
  reply: { executionId: string; attemptId: string; outputContext: unknown; content: unknown },
): Promise<boolean> {
  const owner = await database.resolveRunForExecution(reply.executionId);
  if (owner === undefined) return false;
  if (!(await database.heldReplies.holds(owner.organizationId, owner.triggerRunId))) return false;
  await database.heldReplies.record({
    organizationId: owner.organizationId,
    runId: owner.triggerRunId,
    kind: "reply",
    dedupeKey: `reply:${reply.attemptId}`,
    destination: sourceDestination(reply.outputContext),
    body: typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content),
  });
  return true;
}
