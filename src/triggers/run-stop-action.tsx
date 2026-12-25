import { useCallback, useRef, useState } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import type { RunDetailSnapshot } from "./run-events.js";
import type { BrowserStopResult, StopConfirmation } from "./run-stop.js";

interface StopRunActionProps {
  detail: RunDetailSnapshot;
  terminal: boolean;
  busy: boolean;
  onConfirm:
    | ((confirmation: StopConfirmation) => Promise<BrowserStopResult | undefined>)
    | undefined;
  readImpact: (() => Promise<StopConfirmation | undefined>) | undefined;
}

export function StopRunAction({
  detail,
  terminal,
  busy,
  onConfirm,
  readImpact,
}: StopRunActionProps) {
  const { confirmation, impact, changeOpen, confirm } = useStopConfirmation(
    detail,
    onConfirm,
    readImpact,
  );
  const retrying = detail.stopDetails?.retryAttemptId != null;
  if (hideStopAction(detail, terminal, retrying, onConfirm)) return null;
  const repeat = impact === undefined ? retrying : impact.retryAttemptId !== undefined;
  const label = repeat ? "Stop again" : "Stop run";
  return (
    <ConfirmAction
      label={label}
      title={repeat ? "Send another interrupt?" : "Stop this run?"}
      description={stopDescription(impact?.confirmedPeerCount, repeat, confirmation?.message)}
      confirmLabel={label}
      cancelLabel={repeat ? "Close" : "Keep running"}
      destructive
      busy={busy}
      confirmDisabled={impact === undefined}
      keepOpenOnConfirm
      open={confirmation !== null}
      onOpenChange={changeOpen}
      onConfirm={confirm}
    />
  );
}

function hideStopAction(
  detail: RunDetailSnapshot,
  terminal: boolean,
  retrying: boolean,
  onConfirm: StopRunActionProps["onConfirm"],
) {
  return !detail.canStop || (terminal && !retrying) || onConfirm === undefined;
}

function useStopConfirmation(
  detail: RunDetailSnapshot,
  onConfirm: StopRunActionProps["onConfirm"],
  readImpact: StopRunActionProps["readImpact"],
) {
  const [confirmation, setConfirmation] = useState<{
    impact?: StopConfirmation;
    message?: string;
  } | null>(null);
  const request = useRef(0);
  const snapshotCount = detail.stopDetails?.otherAttachedRunCount;
  const snapshotAttempt = detail.stopDetails?.retryAttemptId;
  const changeOpen = useCallback(
    (open: boolean) => {
      const generation = ++request.current;
      setConfirmation(open ? {} : null);
      if (!open) return;
      const read =
        readImpact?.() ?? Promise.resolve(snapshotImpact(snapshotCount, snapshotAttempt));
      void read
        .catch(() => undefined)
        .then((impact) => {
          if (request.current !== generation) return undefined;
          setConfirmation(
            impact === undefined
              ? { message: "Hub couldn't check the impact. Close the dialog and try again." }
              : { impact },
          );
          return undefined;
        });
    },
    [readImpact, snapshotAttempt, snapshotCount],
  );
  const impact = confirmation?.impact;
  const confirm = useCallback(() => {
    if (impact === undefined || onConfirm === undefined) return;
    const generation = request.current;
    void onConfirm(impact).then((result) => {
      if (request.current !== generation) return undefined;
      if (result?.status === "conflict") {
        setConfirmation({
          impact: { ...impact, confirmedPeerCount: result.otherAttachedRunCount },
          message: "Review the updated impact and confirm again.",
        });
      } else if (result?.status === "stopped") {
        changeOpen(false);
      } else {
        setConfirmation({ impact, message: "Hub couldn't send the Stop request. Try again." });
      }
      return undefined;
    });
  }, [changeOpen, impact, onConfirm]);
  return { confirmation, impact, changeOpen, confirm };
}

function snapshotImpact(
  count: StopConfirmation["confirmedPeerCount"] | undefined,
  attempt: string | null | undefined,
): StopConfirmation | undefined {
  if (count === undefined) return undefined;
  return { confirmedPeerCount: count, ...(attempt == null ? {} : { retryAttemptId: attempt }) };
}

function stopDescription(
  peerCount: number | undefined,
  repeat: boolean,
  message: string | undefined,
): string {
  const previous = repeat ? "Hub could not confirm delivery of the previous interrupt." : undefined;
  if (peerCount === undefined)
    return [previous, message ?? "Checking which runs have work attached to the agent..."]
      .filter(Boolean)
      .join(" ");
  const effect = repeat
    ? "A new interrupt can stop the agent's current work."
    : "Hub will cancel this run, skip its remaining steps, and request an interrupt for active work.";
  const peers =
    peerCount === 0
      ? undefined
      : `${peerCount} other ${peerCount === 1 ? "run has" : "runs have"} work attached to this agent. If the daemon confirms the interrupt, those runs can fail. Overlapping Stops may share one interrupt.`;
  return [
    message,
    previous,
    effect,
    peers,
    "If the daemon is offline, Hub will wait for it to reconnect before sending.",
  ]
    .filter(Boolean)
    .join(" ");
}
