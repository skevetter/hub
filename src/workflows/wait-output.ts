import { z } from "zod";

/** What a running wait step stores, which tells it apart from a running script or request. */
export const WaitingStepSchema = z.discriminatedUnion("wait", [
  z.object({ wait: z.literal("approval"), message: z.string() }),
  z.object({ wait: z.literal("delay"), until: z.string() }),
]);
export type WaitingStep = z.infer<typeof WaitingStepSchema>;

/** What an answered approval stores as its output. */
export const ApprovalAnswerSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  decided_by: z.string(),
  decisionId: z.string(),
});
export type ApprovalDecision = z.infer<typeof ApprovalAnswerSchema>["decision"];

export const APPROVAL_REJECTED_REASON = "approval_rejected";

export function readWaitingStep(output: unknown): WaitingStep | undefined {
  const parsed = WaitingStepSchema.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

export function readApprovalAnswer(output: unknown) {
  const parsed = ApprovalAnswerSchema.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}
