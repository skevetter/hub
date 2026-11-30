import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "pino";
import { respondError, type Err } from "../contract/respond.js";
import { errorForLog, logger as defaultLogger, redact } from "../logger.js";
import { withReference } from "./reference.js";

export { withReference } from "./reference.js";

export type FailureKind =
  | "validation"
  | "authentication"
  | "forbidden"
  | "notFound"
  | "credentialsRejected"
  | "permissionMissing"
  | "rateLimited"
  | "network"
  | "timeout"
  | "upstreamUnavailable"
  | "conflict"
  | "internal";

export class UpstreamFailure extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    kind: FailureKind,
    options: { retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = "UpstreamFailure";
    this.kind = kind;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export type RetryAdvice = { retryable: false } | { retryable: true; retryAfterMs: number };

export function parseRetryAfterMs(value: unknown, nowMs: number): number | undefined {
  if (typeof value !== "string") return undefined;
  const header = trimOws(value);
  if (/^\d+$/u.test(header)) return Math.min(Number(header) * 1_000, Number.MAX_SAFE_INTEGER);
  const date = normalizeHttpDate(header, nowMs);
  if (date === undefined) return undefined;
  const timestamp = Date.parse(date);
  const waitMs = timestamp - nowMs;
  if (!Number.isFinite(waitMs) || waitMs <= 0) return undefined;
  return new Date(timestamp).toUTCString() === date ? waitMs : undefined;
}

// A regex trim is quadratic on long runs of whitespace from an untrusted header.
function trimOws(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t")) start += 1;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end -= 1;
  return value.slice(start, end);
}

function normalizeHttpDate(header: string, nowMs: number): string | undefined {
  if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(header)) {
    return header;
  }
  const rfc850 =
    /^(?<weekday>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>[A-Za-z]{3})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/u;
  const legacy = rfc850.exec(header)?.groups;
  if (legacy) {
    const { weekday = "", day, month, year = "", time = "" } = legacy;
    const date = `${day} ${month}`;
    return `${weekday.slice(0, 3)}, ${date} ${rfc850Year(year, date, time, nowMs)} ${time} GMT`;
  }
  const asctime =
    /^(?<weekday>[A-Za-z]{3}) (?<month>[A-Za-z]{3}) (?<day>\d{2}| \d) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/u;
  const { weekday, day, month, year, time } = asctime.exec(header)?.groups ?? {};
  if (!day) return undefined;
  return `${weekday}, ${day.replace(" ", "0")} ${month} ${year} ${time} GMT`;
}

function rfc850Year(suffix: string, date: string, time: string, nowMs: number): string {
  // Start with the matching year in the cutoff century, then roll back if needed.
  const cutoff = new Date(nowMs);
  const cutoffYear = cutoff.getUTCFullYear() + 50;
  cutoff.setUTCFullYear(cutoffYear);
  let year = Math.floor(cutoffYear / 100) * 100 + Number(suffix);
  if (year > cutoffYear || Date.parse(`${date} ${year} ${time} GMT`) > cutoff.getTime()) {
    year -= 100;
  }
  return String(year).padStart(4, "0");
}

export function retryAdvice(error: unknown): RetryAdvice {
  if (isPermanent(classifyFailure(error))) return { retryable: false };
  return {
    retryable: true,
    retryAfterMs: error instanceof UpstreamFailure ? (error.retryAfterMs ?? 0) : 0,
  };
}

export interface FailureContext {
  operation: string;
  component: string;
  provider?: "github" | "slack" | "discord" | "linear" | "stripe";
  requestId?: string;
  status?: number;
  organizationSlug?: string;
  organizationId?: string;
  projectSlug?: string;
  projectId?: string;
  daemonId?: string;
  executionId?: string;
  method?: string;
  path?: string;
}

export interface FailureReport {
  kind: FailureKind;
  requestId: string;
}

interface FailureMessages {
  fallback: string;
  validation?: string;
  authentication?: string;
  forbidden?: string;
  notFound?: string;
  credentialsRejected?: string;
  permissionMissing?: string;
  rateLimited?: string;
  network?: string;
  timeout?: string;
  upstreamUnavailable?: string;
  conflict?: string;
  internal?: string;
}

export interface ReportOptions {
  logger?: Pick<Logger, "warn" | "error">;
  kind?: FailureKind;
  status?: number;
  /** Boundary-known sensitive values to remove without ever adding them to the log record. */
  scrubValues?: readonly string[];
  /** Additional diagnostics. Sensitive subtrees and request metadata are redacted recursively. */
  diagnostic?: Record<string, unknown>;
}

interface RequestFailureState {
  reported: boolean;
  logger?: Pick<Logger, "warn" | "error">;
}

const requestFailureState = new AsyncLocalStorage<RequestFailureState>();
const reportedErrors = new WeakMap<object, FailureReport>();

export function runWithFailureTracking<T>(
  operation: () => T,
  logger?: Pick<Logger, "warn" | "error">,
): T {
  return requestFailureState.run(
    { reported: false, ...(logger === undefined ? {} : { logger }) },
    operation,
  );
}

export function failureWasReported(): boolean {
  return requestFailureState.getStore()?.reported === true;
}

export function reportFailure(
  error: unknown,
  context: FailureContext,
  options: ReportOptions = {},
): FailureReport {
  const activeRequest = requestFailureState.getStore();
  if (activeRequest !== undefined) activeRequest.reported = true;
  if (typeof error === "object" && error !== null) {
    const existing = reportedErrors.get(error);
    if (existing !== undefined) return existing;
  }
  const report = describeFailure(error, context, options);
  const record = failureRecord(asError(error), context, options, report);
  const log = failureLogger(options, activeRequest);
  if (isPermanent(report.kind)) log.warn(record, `${context.operation} failed`);
  else log.error(record, `${context.operation} failed`);
  if (typeof error === "object" && error !== null) reportedErrors.set(error, report);
  return report;
}

function failureLogger(options: ReportOptions, activeRequest: RequestFailureState | undefined) {
  return options.logger ?? activeRequest?.logger ?? defaultLogger;
}

function describeFailure(error: unknown, context: FailureContext, options: ReportOptions) {
  const kind = options.kind ?? classifyFailure(error, options.status ?? context.status);
  const requestId = context.requestId ?? randomUUID();
  return { kind, requestId };
}

function failureRecord(
  error: Error,
  context: FailureContext,
  options: ReportOptions,
  { kind, requestId }: FailureReport,
) {
  return {
    err: errorForLog(
      error,
      options.scrubValues === undefined ? {} : { scrubValues: options.scrubValues },
    ),
    failureKind: kind,
    requestId,
    ...context,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.diagnostic === undefined
      ? {}
      : {
          diagnostic: redact(
            options.diagnostic,
            options.scrubValues === undefined ? {} : { scrubValues: options.scrubValues },
          ),
        }),
  };
}

export function respondWithFailure(
  error: unknown,
  context: FailureContext,
  messages: FailureMessages,
  options: ReportOptions = {},
): Err {
  const report = reportFailure(error, context, options);
  const message = messages[report.kind] ?? messages.fallback;
  return respondError({
    message: shouldCorrelate(report.kind) ? withReference(message, report.requestId) : message,
  });
}

export function classifyFailure(error: unknown, status?: number): FailureKind {
  if (error instanceof UpstreamFailure) return error.kind;
  const statusKind = classifyStatus(status ?? errorStatus(error));
  if (statusKind !== undefined) return statusKind;
  const code = errorProperty(error, "code") ?? errorProperty(error, "reason");
  const codeKind = code === undefined ? undefined : FAILURE_CODES.get(code);
  if (codeKind !== undefined) return codeKind;
  return classifyErrorIdentity(error);
}

function classifyErrorIdentity(error: unknown): FailureKind {
  const name = error instanceof Error ? error.name : undefined;
  const nameKind = name === undefined ? undefined : classifyErrorName(name);
  if (nameKind !== undefined) return nameKind;
  const causeCode = errorCode(error instanceof Error ? error.cause : undefined);
  return causeCode === undefined ? "internal" : (TRANSPORT_CODES.get(causeCode) ?? "internal");
}

const FAILURE_CODES = new Map<string, FailureKind>([
  ["invalidInput", "validation"],
  ["invalidOrigin", "validation"],
  ["invalid_request", "validation"],
  ["authentication", "authentication"],
  ["unauthenticated", "authentication"],
  ["unauthorized", "authentication"],
  ["forbidden", "forbidden"],
  ["notFound", "notFound"],
  ["not_found", "notFound"],
  ["credentialsRejected", "credentialsRejected"],
  ["permissionMissing", "permissionMissing"],
  ["rateLimited", "rateLimited"],
  ["network", "network"],
  ["unreachable", "network"],
  ["daemon_unreachable", "network"],
  ["timeout", "timeout"],
  ["upstreamUnavailable", "upstreamUnavailable"],
  ["invalidResponse", "upstreamUnavailable"],
  ["configurationConflict", "conflict"],
  ["identityConflict", "conflict"],
  ["conflict", "conflict"],
]);

const TRANSPORT_CODES = new Map<string, FailureKind>([
  ["ETIMEDOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["ENOTFOUND", "network"],
  ["EAI_AGAIN", "network"],
  ["ECONNREFUSED", "network"],
  ["ECONNRESET", "network"],
  ["CERT_HAS_EXPIRED", "network"],
]);

function classifyStatus(status: number | undefined): FailureKind | undefined {
  if (status === undefined || status < 400) return undefined;
  return (
    new Map<number, FailureKind>([
      [401, "authentication"],
      [403, "forbidden"],
      [404, "notFound"],
      [408, "timeout"],
      [409, "conflict"],
      [425, "upstreamUnavailable"],
      [429, "rateLimited"],
    ]).get(status) ?? (status >= 500 ? "internal" : "validation")
  );
}

function classifyErrorName(name: string): FailureKind | undefined {
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  if (name.includes("Forbidden") || name.includes("AccessDenied")) return "forbidden";
  if (name.includes("NotFound")) return "notFound";
  if (name.includes("Conflict")) return "conflict";
  return undefined;
}

function isPermanent(kind: FailureKind): boolean {
  return [
    "validation",
    "authentication",
    "forbidden",
    "notFound",
    "credentialsRejected",
    "permissionMissing",
    "conflict",
  ].includes(kind);
}

function shouldCorrelate(kind: FailureKind): boolean {
  return ["network", "timeout", "rateLimited", "upstreamUnavailable", "internal"].includes(kind);
}

function errorProperty(error: unknown, property: string): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value: unknown = Reflect.get(error, property);
  return typeof value === "string" ? value : undefined;
}

/** Product and upstream request errors carry the HTTP status they answered with. */
function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value: unknown = Reflect.get(error, "status");
  return typeof value === "number" ? value : undefined;
}

function errorCode(error: unknown): string | undefined {
  return errorProperty(error, "code");
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("non-Error failure");
}
