import { useCallback, useMemo, useState, type SubmitEvent } from "react";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { ChoiceList } from "../components/app/choice-list.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { LoadingLine } from "../components/app/loading.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Button } from "../components/ui/button.js";
import type { Result } from "../contract/respond.js";
import { testRefusalMessages } from "../test-runs/refusal.js";
import type { TestEvent, TestEventList, TestResult } from "../test-runs/service.js";

export interface TriggerTestActions {
  list(): Promise<Result<TestEventList>>;
  start(test: {
    receiptId?: string;
    postReplies: boolean;
    requestKey: string;
  }): Promise<Result<TestResult>>;
  /** Called with the new run once it exists. */
  onStarted(runId: string): void;
}

type Listing =
  | { status: "loading" }
  | Extract<TestEventList, { status: "events" | "schedule" }>
  | { status: "failed"; message: string };

const LIST_FAILED = "Hub couldn't list the events for this test.";
const START_FAILED = "Hub couldn't start the test.";
const ALWAYS =
  "The agent runs for real, with the access this trigger gives it. Only Hub's own replies are held back.";

/** Try a trigger on an event Hub already received, whether the trigger is on or off. */
export function TestTrigger({ actions }: { actions: TriggerTestActions }) {
  const test = useTestDialog(actions);
  return (
    <>
      <Button variant="outline" onClick={test.show}>
        Test
      </Button>
      <FormDialog
        open={test.open}
        onOpenChange={test.setOpen}
        title="Test this trigger"
        description={ALWAYS}
        label="Test this trigger"
        submitLabel="Run test"
        busy={test.busy}
        onSubmit={test.submit}
      >
        <TestChoices test={test} />
      </FormDialog>
    </>
  );
}

function useTestDialog(actions: TriggerTestActions) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [receiptId, setReceiptId] = useState<string>();
  const [postReplies, setPostReplies] = useState(false);
  const [failure, setFailure] = useState<string>();
  // One key for each choice, so a double click starts one run.
  const [requestKey, setRequestKey] = useState("");

  const show = useCallback(() => {
    setOpen(true);
    setListing({ status: "loading" });
    setReceiptId(undefined);
    setPostReplies(false);
    setFailure(undefined);
    setRequestKey(crypto.randomUUID());
    void readListing(actions).then(setListing);
  }, [actions]);

  const choose = useCallback((value: string) => {
    setReceiptId(value);
    setFailure(undefined);
    setRequestKey(crypto.randomUUID());
  }, []);

  const submit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (listing.status !== "events" && listing.status !== "schedule") return;
      if (listing.status === "events" && receiptId === undefined) {
        setFailure("Choose an event to test with.");
        return;
      }
      setBusy(true);
      const chosen = receiptId === undefined ? {} : { receiptId };
      void startTest(actions, { ...chosen, postReplies, requestKey }).then((outcome) => {
        setBusy(false);
        if ("failure" in outcome) return setFailure(outcome.failure);
        setOpen(false);
        return actions.onStarted(outcome.runId);
      });
    },
    [actions, listing.status, receiptId, postReplies, requestKey],
  );

  return {
    open,
    setOpen,
    show,
    busy,
    listing,
    receiptId,
    choose,
    postReplies,
    setPostReplies,
    failure,
    submit,
  };
}

function TestChoices({ test }: { test: ReturnType<typeof useTestDialog> }) {
  const { listing } = test;
  if (listing.status === "loading") return <LoadingLine>Loading events</LoadingLine>;
  if (listing.status === "failed") {
    return <FailureAlert title="Cannot test" error={undefined} fallback={listing.message} />;
  }
  return (
    <div className="grid gap-4">
      {listing.status === "schedule" ? (
        <p>A tick now.</p>
      ) : (
        <EventChoices events={listing.events} test={test} />
      )}
      {listing.notHeld.length === 0 ? null : (
        <p className="text-sm text-muted-foreground">
          Not held back: {listing.notHeld.join(", ")}.
        </p>
      )}
      <CheckboxField
        id="test-post-replies"
        label="Post replies and reactions to the original conversation"
        checked={test.postReplies}
        onChange={test.setPostReplies}
      />
      {test.failure === undefined ? null : (
        <FailureAlert title="Test not started" error={undefined} fallback={test.failure} />
      )}
    </div>
  );
}

function EventChoices({
  events,
  test,
}: {
  events: readonly TestEvent[];
  test: ReturnType<typeof useTestDialog>;
}) {
  const choices = useMemo(() => events.map(eventChoice), [events]);
  if (events.length === 0) {
    return (
      <p>
        No stored events yet. Cause the event once, such as by opening a pull request or sending a
        message, then test with it here.
      </p>
    );
  }
  return (
    <ChoiceList
      label="Event"
      name="receiptId"
      choices={choices}
      value={test.receiptId}
      onChange={test.choose}
    />
  );
}

function eventChoice(event: TestEvent) {
  const verdict =
    event.filteredBecause === undefined
      ? "Passes this trigger's filters"
      : `Would be filtered out: ${event.filteredBecause}`;
  return {
    value: event.receiptId,
    label: event.about,
    description: (
      <>
        <RelativeTime value={event.receivedAt} />. {verdict}
      </>
    ),
  };
}

async function readListing(actions: TriggerTestActions): Promise<Listing> {
  try {
    const result = await actions.list();
    if (result.status === "error") return { status: "failed", message: LIST_FAILED };
    const list = result.data;
    if (list.status === "events" || list.status === "schedule") return list;
    return {
      status: "failed",
      message:
        list.status === "refused"
          ? testRefusalMessages[list.reason]
          : testRefusalMessages.trigger_missing,
    };
  } catch {
    return { status: "failed", message: LIST_FAILED };
  }
}

async function startTest(
  actions: TriggerTestActions,
  test: Parameters<TriggerTestActions["start"]>[0],
): Promise<{ runId: string } | { failure: string }> {
  try {
    const result = await actions.start(test);
    if (result.status === "ok" && result.data.status === "started") return result.data;
    if (result.status === "ok" && result.data.status === "refused") {
      return { failure: testRefusalMessages[result.data.reason] };
    }
  } catch {
    return { failure: START_FAILED };
  }
  return { failure: START_FAILED };
}
