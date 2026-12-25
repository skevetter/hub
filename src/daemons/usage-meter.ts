/**
 * What one agent execution used, as the agent reported it.
 *
 * Providers report usage differently, so a reading cannot simply be stored or summed:
 * - Claude Code and ACP agents report the tokens of each turn when it ends.
 * - Codex and OpenCode report the tokens of each model request as it finishes.
 * - Pi and OMP report a running total for the whole agent session.
 * Cost, where reported (Codex reports none), is always a running total for the session and is the
 * agent's own estimate. A continued session therefore starts from what the daemon already held
 * before this execution's prompt.
 */

/** The daemon's usage fields, before any of the accounting above. */
export interface AgentUsageReport {
  inputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalCostUsd?: number | undefined;
}

export type UsageReading =
  /** The agent's state before this execution's prompt. */
  | { kind: "before_prompt"; usage?: AgentUsageReport | undefined }
  | { kind: "turn_started" }
  | { kind: "usage_updated"; provider: string; usage?: AgentUsageReport | undefined }
  | {
      kind: "turn_ended";
      provider: string;
      usage?: AgentUsageReport | undefined;
    };

export interface ExecutionUsage {
  /** `null` means the agent never reported it, which is not the same as zero. */
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  /** The agent's estimate at list prices, not a bill. */
  costUsd: number | null;
  meter: {
    start: AgentUsageReport;
    last: AgentUsageReport;
    turnEnded: boolean;
  };
}

const TOKEN_FIELDS = ["inputTokens", "cachedInputTokens", "outputTokens"] as const;
type TokenAccounting = "per_turn" | "per_request" | "session_total";

function tokenAccounting(provider: string): TokenAccounting {
  if (provider === "codex" || provider === "opencode") return "per_request";
  if (provider === "pi" || provider === "omp") return "session_total";
  return "per_turn";
}

export function hasCountableUsage(usage: AgentUsageReport | undefined): boolean {
  return (
    usage !== undefined &&
    (usage.inputTokens !== undefined ||
      usage.outputTokens !== undefined ||
      usage.totalCostUsd !== undefined)
  );
}

function sameReport(left: AgentUsageReport, right: AgentUsageReport): boolean {
  return (
    TOKEN_FIELDS.every((field) => left[field] === right[field]) &&
    left.totalCostUsd === right.totalCostUsd
  );
}

/** A running total less what it stood at before; a total that went backwards was restarted. */
function since(total: number, start: number | undefined): number {
  return start === undefined || total < start ? total : total - start;
}

function empty(start: AgentUsageReport): ExecutionUsage {
  return {
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    costUsd: null,
    meter: { start, last: start, turnEnded: false },
  };
}

type CountableReading = Extract<UsageReading, { kind: "usage_updated" | "turn_ended" }>;

/**
 * Folds one reading into an execution's usage. Returns `previous` itself when nothing changed, so
 * the caller can skip the write. `finished` says the execution is already terminal: the turn that
 * finished it still counts, later turns on the same agent belong to someone else.
 */
export function meterUsage(
  previous: ExecutionUsage | null,
  reading: UsageReading,
  finished: boolean,
): ExecutionUsage | null {
  if (finished && previous?.meter.turnEnded === true) return previous;
  if (reading.kind === "before_prompt") return baseline(previous, reading.usage);
  if (reading.kind === "turn_started") return finished ? previous : turnEnded(previous, false);
  const counted = count(previous, reading);
  return reading.kind === "turn_ended" ? turnEnded(counted ?? empty({}), true) : counted;
}

function baseline(
  previous: ExecutionUsage | null,
  usage: AgentUsageReport | undefined,
): ExecutionUsage | null {
  return previous === null && usage !== undefined && hasCountableUsage(usage)
    ? empty(usage)
    : previous;
}

function turnEnded(usage: ExecutionUsage, ended: boolean): ExecutionUsage;
function turnEnded(usage: ExecutionUsage | null, ended: boolean): ExecutionUsage | null;
function turnEnded(usage: ExecutionUsage | null, ended: boolean): ExecutionUsage | null {
  return usage === null || usage.meter.turnEnded === ended
    ? usage
    : { ...usage, meter: { ...usage.meter, turnEnded: ended } };
}

function count(previous: ExecutionUsage | null, reading: CountableReading): ExecutionUsage | null {
  const { usage } = reading;
  if (usage === undefined || !hasCountableUsage(usage)) return previous;
  const current = previous ?? empty({});
  const next: ExecutionUsage = {
    ...current,
    ...countTokens(current, reading, usage),
    meter: { ...current.meter, last: usage },
  };
  const cost = countCost(current, usage);
  if (cost !== null) next.costUsd = cost;
  const changed = [...TOKEN_FIELDS, "costUsd" as const].some(
    (field) => next[field] !== current[field],
  );
  return changed ? next : previous;
}

/** The token fields this reading moves. */
function countTokens(
  current: ExecutionUsage,
  reading: CountableReading,
  usage: AgentUsageReport,
): Partial<Pick<ExecutionUsage, (typeof TOKEN_FIELDS)[number]>> {
  const accounting = tokenAccounting(reading.provider);
  const runningTotal = accounting === "session_total";
  if (!runningTotal && !addsTokens(accounting, reading, usage, current.meter.last)) return {};
  return Object.fromEntries(
    TOKEN_FIELDS.flatMap((field) => {
      const value = usage[field];
      if (value === undefined) return [];
      return [
        [
          field,
          runningTotal ? since(value, current.meter.start[field]) : (current[field] ?? 0) + value,
        ],
      ];
    }),
  );
}

function addsTokens(
  accounting: "per_turn" | "per_request",
  reading: Extract<UsageReading, { kind: "usage_updated" | "turn_ended" }>,
  usage: AgentUsageReport,
  last: AgentUsageReport,
): boolean {
  // A turn's end repeats the last request's figures.
  if (accounting === "per_request") return !sameReport(usage, last);
  // Claude Code reports a failed turn's figures as an update; those carry the cost.
  return reading.kind === "turn_ended" || usage.totalCostUsd !== undefined;
}

/** The execution's cost after this report, or `null` when the report does not price it. */
function countCost(current: ExecutionUsage, usage: AgentUsageReport): number | null {
  const total = usage.totalCostUsd;
  // Agents that cannot price a model report zero.
  if (total === undefined || total <= 0) return null;
  const value = Math.max(current.costUsd ?? 0, since(total, current.meter.start.totalCostUsd));
  return value > 0 ? value : null;
}
