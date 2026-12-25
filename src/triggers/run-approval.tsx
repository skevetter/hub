import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import { FailureAlert, type Failure } from "../components/app/failure-alert.js";
import { Section } from "../components/app/section.js";
import { StickyActions } from "../components/app/sticky-actions.js";
import { Button } from "../components/ui/button.js";
import { readWaitingStep, type ApprovalDecision } from "../workflows/wait-output.js";
import { decideRunStep } from "./functions.js";
import type { RunDetailSnapshot, RunEventPage } from "./run-events.js";
import { runDetailKey } from "./use-run-events.js";

export interface PendingApproval {
  stepId: string;
  message: string;
}

/** The approval the run is waiting on, if it is waiting on one. */
export function pendingApproval(steps: RunDetailSnapshot["steps"]): PendingApproval | undefined {
  for (const step of steps) {
    const waiting = step.status === "running" ? readWaitingStep(step.output) : undefined;
    if (waiting?.wait === "approval") return { stepId: step.stepId, message: waiting.message };
  }
  return undefined;
}

export function useStepDecision(organizationSlug: string, runId: string) {
  const send = useServerFn(decideRunStep);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (answer: { stepId: string; decision: ApprovalDecision }) =>
      send({ data: { organizationSlug, runId, ...answer } }),
    // A refused answer also means the page is behind.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) }),
  });
}

export type Decide = (decision: ApprovalDecision) => void;

export interface ApprovalProps {
  approval: PendingApproval;
  canDecide: boolean;
  busy: boolean;
  onDecide: Decide | undefined;
  error?: Failure | undefined;
}

export function RunApprovalSection({ approval, canDecide, busy, onDecide, error }: ApprovalProps) {
  return (
    <Section title="Waiting for approval">
      {error == null ? null : (
        <FailureAlert
          title="Answer not recorded"
          error={error}
          fallback="Hub couldn't record your answer."
        />
      )}
      {approval.message === "" ? null : (
        <p className="max-w-prose text-base wrap-anywhere whitespace-pre-wrap">
          {approval.message}
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        {canDecide
          ? `Step ${approval.stepId} continues when you approve it. Rejecting fails the run.`
          : "An owner, an admin or the person who started the run can approve this."}
      </p>
      {canDecide && onDecide !== undefined ? (
        <div className="hidden gap-2 md:flex">
          <DecisionButtons busy={busy} onDecide={onDecide} />
        </div>
      ) : null}
    </Section>
  );
}

/** On phones the two answers stay in reach above the bottom bar. */
export function RunApprovalStickyActions({ canDecide, busy, onDecide }: ApprovalProps) {
  if (!canDecide || onDecide === undefined) return null;
  return (
    <StickyActions>
      <DecisionButtons busy={busy} onDecide={onDecide} />
    </StickyActions>
  );
}

function DecisionButtons({ busy, onDecide }: { busy: boolean; onDecide: Decide }) {
  const approve = useCallback(() => onDecide("approved"), [onDecide]);
  const reject = useCallback(() => onDecide("rejected"), [onDecide]);
  return (
    <>
      <Button type="button" disabled={busy} onClick={approve}>
        Approve
      </Button>
      <ConfirmAction
        label="Reject"
        title="Reject this step?"
        description="The run fails and its later steps do not run."
        confirmLabel="Reject"
        cancelLabel="Keep waiting"
        destructive
        busy={busy}
        onConfirm={reject}
      />
    </>
  );
}

export interface Answering {
  decisionBusy: boolean;
  onDecide: Decide | undefined;
  decisionError?: Failure | undefined;
}

function hasWaitingStep(steps: RunDetailSnapshot["steps"]) {
  return steps.some(
    (step) => step.status === "running" && readWaitingStep(step.output) !== undefined,
  );
}

/** A step that started or ended after the page was read has output the page does not have yet. */
function useStepEventRefresh(
  detail: RunDetailSnapshot,
  events: RunEventPage["events"],
  organizationSlug: string,
) {
  const queryClient = useQueryClient();
  const runId = detail.run.id;
  const read = detail.timeline.events.at(-1)?.seq ?? 0;
  const changed = events.reduce(
    (latest, event) =>
      event.kind === "step_started" || event.kind === "step_finished" ? event.seq : latest,
    0,
  );
  useEffect(() => {
    if (changed <= read) return;
    void queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) });
  }, [changed, organizationSlug, queryClient, read, runId]);
}

/** What the page needs to answer the approval the run is waiting on. */
export function useRunAnswer(
  detail: RunDetailSnapshot,
  state: RunEventPage,
  organizationSlug: string,
) {
  useStepEventRefresh(detail, state.events, organizationSlug);
  const decision = useStepDecision(organizationSlug, detail.run.id);
  const sendDecision = decision.mutate;
  const stepId = state.status === "running" ? pendingApproval(detail.steps)?.stepId : undefined;
  const onDecide = useCallback(
    (answer: ApprovalDecision) => {
      if (stepId !== undefined) sendDecision({ stepId, decision: answer });
    },
    [sendDecision, stepId],
  );
  return {
    waiting: state.status === "running" && hasWaitingStep(detail.steps),
    onDecide,
    decisionBusy: decision.isPending,
    decisionError: decision.data?.status === "error" ? decision.data : decision.error,
  };
}

/** The props of the approval the run is waiting on, or none once it has ended. */
export function approvalProps(
  detail: RunDetailSnapshot,
  terminal: boolean,
  answering: Answering,
): ApprovalProps | undefined {
  const approval = terminal ? undefined : pendingApproval(detail.steps);
  if (approval === undefined) return undefined;
  return {
    approval,
    canDecide: detail.canDecide === true,
    busy: answering.decisionBusy,
    onDecide: answering.onDecide,
    error: answering.decisionError,
  };
}
