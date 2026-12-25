import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useMemo } from "react";
import { PageAlert } from "../components/app/page-alert.js";
import { Section } from "../components/app/section.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { Button } from "../components/ui/button.js";
import { dollars } from "../config/limits.js";
import { useSnapshotQuery } from "../queries/index.js";
import { COST_ESTIMATE_NOTE } from "../usage/format.js";
import { resumePausedTrigger, triggerLimits } from "./functions.js";
import type { TriggerLimitStatus } from "./status.js";

interface Scope {
  organizationSlug: string;
  triggerId: string;
}

function useTriggerLimits(scope: Scope): TriggerLimitStatus | null {
  const load = useServerFn(triggerLimits);
  const snapshot = useSnapshotQuery({
    queryKey: ["trigger-limits", scope.organizationSlug, scope.triggerId],
    queryFn: () => load({ data: scope }),
  });
  return snapshot.data ?? null;
}

/** Says a paused trigger is paused, and lets whoever can change it start it again. */
export function TriggerPauseAlert({ canManage, ...scope }: Scope & { canManage: boolean }) {
  const status = useTriggerLimits(scope);
  const queryClient = useQueryClient();
  const command = useServerFn(resumePausedTrigger);
  const resume = useMutation({
    mutationFn: command,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["trigger-limits"] }),
  });
  const { mutate } = resume;
  const { organizationSlug, triggerId } = scope;
  const start = useCallback(() => {
    mutate({ data: { organizationSlug, triggerId } });
  }, [mutate, organizationSlug, triggerId]);
  const pending = resume.isPending;
  const button = useMemo(
    () =>
      canManage ? (
        <Button variant="outline" onClick={start} disabled={pending}>
          Resume
        </Button>
      ) : undefined,
    [canManage, start, pending],
  );
  if (status?.pause == null) return null;
  const failed = resume.isError || resume.data?.status === "error";
  return (
    <PageAlert
      title={`Paused after ${String(status.pause.failures)} runs in a row did not finish`}
      action={button}
    >
      <p>
        {failed
          ? "Hub couldn't resume this trigger. Try again."
          : "Events which match it are recorded as rejected until it is resumed or saved."}
      </p>
    </PageAlert>
  );
}

/** What the trigger has used of its limits. Nothing is shown for a trigger without any. */
export function TriggerLimits(scope: Scope) {
  const status = useTriggerLimits(scope);
  if (status === null) return null;
  return (
    <Section title="Limits" {...costNote(status)}>
      <SummaryPanel label="Trigger limits" rows={limitRows(status)} inline />
    </Section>
  );
}

/** Said once above the figures, when one of them is money. */
function costNote({ limits }: TriggerLimitStatus): { description?: string } {
  const money = limits.daily_cost_usd !== undefined || limits.run_cost_usd !== undefined;
  return money ? { description: COST_ESTIMATE_NOTE } : {};
}

const runCount = (count: number) => `${String(count)} ${count === 1 ? "run" : "runs"}`;

/** Reported cost first; an estimate is always named as one and never added into it. */
function spend(status: TriggerLimitStatus, limitUsd: number): string {
  const { costUsd, estimatedUsd, estimatedRuns, runsWithoutCost } = status;
  const estimate =
    estimatedRuns === 0
      ? ""
      : `, plus Hub's estimate of $${estimatedUsd.toFixed(2)} for ${runCount(estimatedRuns)} stopped on a permission request`;
  const unreported =
    runsWithoutCost === 0 ? "" : `. ${runCount(runsWithoutCost)} reported no cost.`;
  return `$${costUsd.toFixed(2)} of ${dollars(limitUsd)}${estimate}${unreported}`;
}

function limitRows(status: TriggerLimitStatus) {
  const { limits, runs } = status;
  const rows: { label: string; value: string }[] = [];
  if (limits.daily_cost_usd !== undefined) {
    rows.push({ label: "Spend in 24 hours", value: spend(status, limits.daily_cost_usd) });
  }
  if (limits.daily_runs !== undefined) {
    rows.push({
      label: "Runs in 24 hours",
      value: `${String(runs)} of ${String(limits.daily_runs)}`,
    });
  }
  if (limits.run_cost_usd !== undefined) {
    rows.push({ label: "One run", value: `Stops at ${dollars(limits.run_cost_usd)}` });
  }
  if (limits.consecutive_failures !== undefined) {
    rows.push({
      label: "Failures",
      value: `Pauses after ${String(limits.consecutive_failures)} in a row`,
    });
  }
  return rows;
}
