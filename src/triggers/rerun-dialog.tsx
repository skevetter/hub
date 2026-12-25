import { useCallback, useState } from "react";
import { ConfirmAction } from "../components/app/confirm-action.js";
import type { Result } from "../contract/respond.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { cn } from "../lib/utils.js";
import { rerunRefusalMessages, type RerunRefusal } from "../reruns/refusal.js";
import type { RerunCheck, RerunResult } from "../reruns/rerun.js";

export interface RunRerunActions {
  check(): Promise<Result<RerunCheck>>;
  start(requestKey: string): Promise<Result<RerunResult>>;
}

type Answer =
  | { status: "checking" }
  | { status: "ready"; description: string }
  | { status: "refused"; reason: RerunRefusal; triggerId?: string }
  | { status: "failed"; message: string };

/** Run a finished run again, after saying what that will do, or why it cannot. */
export function RunAgain({
  actions,
  organizationSlug,
}: {
  actions: RunRerunActions;
  organizationSlug: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<Answer>({ status: "checking" });
  // One key for each time the dialog opens, so a double click starts one run.
  const [requestKey, setRequestKey] = useState("");

  const changeOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!next) return;
      setRequestKey(crypto.randomUUID());
      setAnswer({ status: "checking" });
      void readCheck(actions).then(setAnswer);
    },
    [actions],
  );

  const confirm = useCallback(() => {
    setBusy(true);
    void startRun(actions, requestKey).then((failure) => {
      setBusy(false);
      if (failure === undefined) setOpen(false);
      else setAnswer(failure);
      return undefined;
    });
  }, [actions, requestKey]);

  return (
    <ConfirmAction
      label="Run again"
      title="Run again?"
      description={answer.status === "ready" ? answer.description : "Checking this run."}
      confirmLabel="Run again"
      cancelLabel={answer.status === "ready" ? "Cancel" : "Close"}
      refusal={refusalFor(answer, organizationSlug)}
      busy={busy}
      confirmDisabled={answer.status !== "ready"}
      keepOpenOnConfirm
      open={open}
      onOpenChange={changeOpen}
      onConfirm={confirm}
    />
  );
}

async function readCheck(actions: RunRerunActions): Promise<Answer> {
  try {
    return readAnswer(await actions.check());
  } catch {
    return { status: "failed", message: CHECK_FAILED };
  }
}

const CHECK_FAILED = "Hub couldn't check whether this run can run again.";
const START_FAILED = "Hub couldn't run this again.";

function readAnswer(result: Result<RerunCheck>): Answer {
  if (result.status === "error") return { status: "failed", message: CHECK_FAILED };
  const check = result.data;
  if (check.status === "run_not_found")
    return { status: "failed", message: "This run is unavailable." };
  if (check.status === "refused") return check;
  return { status: "ready", description: rerunDescription(check.triggerName, check.repliesAgain) };
}

/** What the person is about to set off. */
export function rerunDescription(triggerName: string, repliesAgain: boolean): string {
  const reply = repliesAgain
    ? " The agent's reply will be posted to the original thread again."
    : "";
  return `Runs ${triggerName} again with the same event and the trigger as it is now.${reply}`;
}

/** Undefined once the new run exists. */
async function startRun(actions: RunRerunActions, requestKey: string): Promise<Answer | undefined> {
  try {
    const result = await actions.start(requestKey);
    if (result.status === "ok" && result.data.status === "rerun") return undefined;
    if (result.status === "ok" && result.data.status === "refused") return result.data;
  } catch {
    return { status: "failed", message: START_FAILED };
  }
  return { status: "failed", message: START_FAILED };
}

function refusalFor(answer: Answer, organizationSlug: string) {
  if (answer.status === "failed") return answer.message;
  if (answer.status !== "refused") return undefined;
  return (
    <>
      {rerunRefusalMessages[answer.reason]}
      {answer.triggerId === undefined ? null : (
        <>
          {" "}
          <a
            className={cn("text-link underline underline-offset-4", PHONE_LINK)}
            href={`/o/${encodeURIComponent(organizationSlug)}/triggers/${encodeURIComponent(answer.triggerId)}`}
          >
            Open the trigger
          </a>
        </>
      )}
    </>
  );
}
