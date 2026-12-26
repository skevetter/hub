/** How agent usage reads on screen. Every cost is the agent's own estimate, so it says "About". */

export interface UsageFigures {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

const COST_NOT_REPORTED = "Not reported";
/** For runs of scripts and requests alone, which have nothing to report. */
export const NO_AGENT = "No agent ran";

/** Claude Code, for one, prices a model name it does not know as its large model. */
export const COST_ESTIMATE_NOTE =
  "The agent's own estimate. It can be too high for custom model names.";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatCost(costUsd: number | null): string {
  if (costUsd === null) return COST_NOT_REPORTED;
  return costUsd < 0.01 ? "Under $0.01" : `About ${dollars.format(costUsd)}`;
}

export function formatTokens({
  inputTokens,
  cachedInputTokens,
  outputTokens,
}: UsageFigures): string {
  const parts = [
    inputTokens === null ? null : `${compact.format(inputTokens)} input`,
    cachedInputTokens === null || cachedInputTokens === 0
      ? null
      : `${compact.format(cachedInputTokens)} cached`,
    outputTokens === null ? null : `${compact.format(outputTokens)} output`,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "Not reported" : parts.join(" · ");
}

/** Sums what was reported; `null` only when nothing was. */
export function totalUsage(usages: readonly (UsageFigures | null)[]): UsageFigures {
  const sum = (field: keyof UsageFigures) =>
    usages.reduce<number | null>((total, usage) => {
      const value = usage?.[field] ?? null;
      return value === null ? total : (total ?? 0) + value;
    }, null);
  return {
    inputTokens: sum("inputTokens"),
    cachedInputTokens: sum("cachedInputTokens"),
    outputTokens: sum("outputTokens"),
    costUsd: sum("costUsd"),
  };
}

export interface RunTotals {
  runs: number;
  didNotFinish: number;
  agentRuns: number;
  runsWithoutCost: number;
  costUsd: number | null;
}

/** Adds up rows of runs. The cost is `null` only when none was reported. */
export function totalRuns(rows: readonly RunTotals[]): RunTotals {
  return rows.reduce<RunTotals>(
    (total, row) => ({
      runs: total.runs + row.runs,
      didNotFinish: total.didNotFinish + row.didNotFinish,
      agentRuns: total.agentRuns + row.agentRuns,
      runsWithoutCost: total.runsWithoutCost + row.runsWithoutCost,
      costUsd: row.costUsd === null ? total.costUsd : (total.costUsd ?? 0) + row.costUsd,
    }),
    { runs: 0, didNotFinish: 0, agentRuns: 0, runsWithoutCost: 0, costUsd: null },
  );
}

/** A figure's numeral, which its unit already calls an estimate. */
export function formatCostFigure({ costUsd, agentRuns }: RunTotals): string {
  if (agentRuns === 0) return NO_AGENT;
  if (costUsd === null) return COST_NOT_REPORTED;
  return costUsd < 0.01 && costUsd > 0 ? "<$0.01" : dollars.format(costUsd);
}

/** What a figure says about the cost it shows: the period, and what the cost leaves out. */
export function costCaption(days: number, { costUsd, agentRuns, runsWithoutCost }: RunTotals) {
  const period = `In ${String(days)} days.`;
  if (costUsd === null || runsWithoutCost === 0) return period;
  return `${period} ${String(runsWithoutCost)} of ${String(agentRuns)} agent runs not fully reported.`;
}
