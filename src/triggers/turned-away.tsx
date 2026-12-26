import { useLocation } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect, useRef } from "react";

import { EmptyState } from "../components/app/empty-state.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { TwoLine } from "../components/app/two-line.js";
import { useSnapshotQuery } from "../queries/index.js";
import type { TestEvent, TurnedAwayList } from "../test-runs/service.js";
import { triggerTurnedAwayEvents } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";

/** Where "Review trigger filters" lands. */
export const TURNED_AWAY_ANCHOR = "events-not-started";

export function TriggerTurnedAway({ organizationSlug, triggerId }: TriggerReadScope) {
  const load = useServerFn(triggerTurnedAwayEvents);
  const snapshot = useSnapshotQuery({
    queryKey: ["triggers", organizationSlug, triggerId, "turned-away"],
    queryFn: () => load({ data: { organizationSlug, triggerId } }),
  });
  const anchor = useScrollWhenRead(snapshot.status !== "pending");
  // A trigger started by hand, or one which is gone, has no events to judge.
  if (snapshot.data !== undefined && snapshot.data.status !== "events") return null;
  return (
    <>
      {/* Beside the section, not around it: a wrapper would take away the space after it. */}
      <div id={TURNED_AWAY_ANCHOR} ref={anchor} className="scroll-mt-20" />
      <Section
        title="Events that did not start it"
        description="Recent events its filters turn away, judged against the current version."
      >
        <TurnedAwayContent snapshot={snapshot} />
      </Section>
    </>
  );
}

/** The router scrolls before the list is read, so a link to the list scrolls again after. */
function useScrollWhenRead(read: boolean) {
  const element = useRef<HTMLDivElement>(null);
  const hash = useLocation({ select: (location) => location.hash });
  useEffect(() => {
    if (read && hash === TURNED_AWAY_ANCHOR) element.current?.scrollIntoView();
  }, [hash, read]);
  return element;
}

function TurnedAwayContent({
  snapshot,
}: {
  snapshot: ReturnType<typeof useSnapshotQuery<TurnedAwayList>>;
}) {
  const { refetch } = snapshot;
  const retry = useCallback(() => {
    refetch();
  }, [refetch]);
  if (snapshot.status === "pending") return <LoadingLine>Checking recent events</LoadingLine>;
  if (snapshot.status === "error") {
    return (
      <FailureAlert
        title="Events unavailable"
        error={snapshot.error}
        fallback="Hub couldn't check which events were turned away."
        onRetry={retry}
      />
    );
  }
  if (snapshot.data.status !== "events" || snapshot.data.events.length === 0)
    return <EmptyState title="No recent event was turned away" />;
  return (
    <RecordList label="Events that did not start it">
      {snapshot.data.events.map((event) => (
        <TurnedAwayEvent key={event.receiptId} event={event} />
      ))}
    </RecordList>
  );
}

function TurnedAwayEvent({ event }: { event: TestEvent }) {
  const reason = wrapping(event.filteredBecause);
  const detail = whenAndWhat(event);
  return (
    <RecordRow>
      <TwoLine primary={reason} secondary={detail} prose />
    </RecordRow>
  );
}

function wrapping(text: string | undefined) {
  return <span className="wrap-anywhere">{text}</span>;
}

function whenAndWhat({ receivedAt, about }: TestEvent) {
  return (
    <span className="wrap-anywhere">
      <RelativeTime value={receivedAt} />, {about}
    </span>
  );
}
