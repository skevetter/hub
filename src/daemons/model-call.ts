import { z } from "zod";

const Diagnostic = z.object({ error: z.string(), code: z.string().optional() });
const StoredEvidence = z.object({
  modelCall: z.object({
    watching: z.literal(true).optional(),
    answered: z.literal(true).optional(),
    watchGap: z.literal(true).optional(),
    turnFailed: Diagnostic.optional(),
    agentError: Diagnostic.optional(),
  }),
});

export type ModelCallEvidence = z.infer<typeof StoredEvidence>["modelCall"];

export function readModelCall(result: unknown): ModelCallEvidence | undefined {
  return StoredEvidence.safeParse(result).data?.modelCall;
}

export function modelCallDiagnostics(result: unknown) {
  const { turnFailed, agentError } = readModelCall(result) ?? {};
  if (turnFailed === undefined && agentError === undefined) return {};
  return { modelCall: { turnFailed, agentError } };
}

const MATCHES = [
  [
    "model_billing_failed",
    /^(?:402|billing_error|billing_failed|payment_required|insufficient_credits|insufficient_balance)$/u,
    /\b(?:billing_error|payment_required|credit balance|insufficient (?:credits|balance)|payment required|billing (?:issue|problem|error))\b/iu,
  ],
  [
    "model_authentication_failed",
    /^(?:401|403|authentication_(?:failed|error)|authorization_(?:failed|error)|permission_error|invalid_api_key|unauthorized|forbidden)$/u,
    /\b(?:authentication_(?:failed|error)|invalid_api_key|authentication failed|unauthori[sz]ed|invalid (?:x-)?api[ -]key|(?:api[ -]key|sign.in) (?:was )?(?:invalid|refused))\b|\b(?:HTTP|API Error:)\s*(?:401|403)\b/iu,
  ],
  [
    "model_rate_limited",
    /^(?:429|rate_limit(?:ed|_error|_exceeded)?|usage_limit(?:_exceeded)?|quota_exceeded|insufficient_quota)$/u,
    /\b(?:rate|usage) limit\b|\b(?:rate_limit(?:ed|_error|_exceeded)?|quota_exceeded|insufficient_quota|too many requests|quota exceeded)\b|\b(?:HTTP|API Error:)\s*429\b/iu,
  ],
  [
    "model_not_found",
    /^(?:404|model_not_found|model_unavailable|unknown_model|not_found_error)$/u,
    /\b(?:model_not_found|unknown model|model\b[^\n]{0,100}\b(?:not found|does not exist))\b/iu,
  ],
  [
    "model_service_unreachable",
    /^(?:500|502|503|504|529|api_connection_error|connection_error|network_error|api_error|service_unavailable|overloaded_error|econnrefused|econnreset|enotfound|etimedout)$/u,
    /\b(?:econnrefused|econnreset|enotfound|etimedout|network error|connection refused|unable to connect|service unavailable|overloaded_error)\b|\b(?:HTTP|API Error:)\s*(?:500|502|503|504|529)\b/iu,
  ],
] as const;

function codeReason(code: string | undefined) {
  const normalized = code?.trim().toLowerCase();
  if (normalized === undefined) return undefined;
  return MATCHES.find(([, codes]) => codes.test(normalized))?.[0];
}

export function modelCallTextReason(error: string | undefined) {
  if (error === undefined) return undefined;
  return MATCHES.find(([, , text]) => text.test(error))?.[0];
}

function diagnosticReason({ turnFailed, agentError }: ModelCallEvidence) {
  return (
    codeReason(turnFailed?.code) ??
    codeReason(agentError?.code) ??
    modelCallTextReason(turnFailed?.error) ??
    modelCallTextReason(agentError?.error)
  );
}

/** `silenceCounts`: a deadline passed while Hub could have heard the agent's answer. */
export function modelFailureReason(evidence: ModelCallEvidence | undefined, silenceCounts = false) {
  if (evidence === undefined) return undefined;
  return (
    diagnosticReason(evidence) ??
    (silenceCounts &&
    evidence.watching === true &&
    evidence.answered !== true &&
    evidence.watchGap !== true
      ? "model_never_answered"
      : undefined)
  );
}

export function safeAgentReport(
  report: string | undefined,
  evidence: ModelCallEvidence | undefined,
): string | undefined {
  if (
    report === undefined ||
    modelFailureReason(evidence) !== undefined ||
    report.startsWith("API Error:")
  )
    return undefined;
  if (evidence !== undefined && includesDiagnostic(report, evidence)) return undefined;
  return report;
}

function includesDiagnostic(report: string, { turnFailed, agentError }: ModelCallEvidence) {
  return [turnFailed?.error, agentError?.error].some((error) => {
    const text = error?.trim();
    return Boolean(text && report.includes(text));
  });
}

export function modelCallDiagnostic(error: string, code?: string) {
  const safe = (value: string) =>
    Buffer.from(value.slice(0, 8_000)).toString("utf8").replaceAll("\0", "");
  return { error: safe(error), ...(code === undefined ? {} : { code: safe(code) }) };
}
