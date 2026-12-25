import { z } from "zod";

const CheckRunSchema = z.object({
  name: z.string(),
  /** Null while the run is queued or running. */
  conclusion: z.string().nullable(),
  url: z.string(),
});
export type CheckRun = z.infer<typeof CheckRunSchema>;

const WaitingChecksSchema = z.object({
  wait: z.literal("github_checks"),
  repo: z.string(),
  ref: z.string(),
  /** The commit `ref` named at the first read. Later reads check this one. */
  sha: z.string().optional(),
  startedAt: z.string(),
  runs: z.array(CheckRunSchema).optional(),
  errorCount: z.number().optional(),
});
export type WaitingChecks = z.infer<typeof WaitingChecksSchema>;

/** What a finished CI wait stores as its output and later steps can read. */
export const GitHubChecksResultSchema = z
  .object({
    conclusion: z.enum(["success", "failure", "none"]),
    sha: z.string(),
    runs: z.array(CheckRunSchema),
    failed: z.string(),
  })
  .strict();
export type GitHubChecksResult = z.infer<typeof GitHubChecksResultSchema>;

/** Starts the failure reason of a CI wait whose checks could not be read. */
export const CHECKS_UNAVAILABLE_REASON = "github_checks_unavailable";

/** What a running wait step stores, which tells it apart from a running script or request. */
export const WaitingStepSchema = z.discriminatedUnion("wait", [
  z.object({ wait: z.literal("approval"), message: z.string() }),
  z.object({ wait: z.literal("delay"), until: z.string() }),
  WaitingChecksSchema,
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

export function readGitHubChecksResult(output: unknown) {
  const parsed = GitHubChecksResultSchema.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

export function readApprovalAnswer(output: unknown) {
  const parsed = ApprovalAnswerSchema.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}
