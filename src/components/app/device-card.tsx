import type { ReactNode } from "react";
import { Skeleton } from "../ui/skeleton.js";
import { describeDaemonClose } from "./daemon-close.js";
import { RelativeTime } from "./relative-time.js";
import { StateBlock } from "./state-block.js";
import { daemonState, type DaemonState } from "./state-label.js";
import { SummaryPanel, type SummaryRow } from "./summary-panel.js";
import { TwoLine } from "./two-line.js";

// One record on the page's grid: state, machine, actions, then its facts under the machine. On a
// phone the state sits above the machine, beside the actions.
const ROW =
  "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-3 py-4 md:grid-cols-[7rem_minmax(0,1fr)_auto]";
const STATE = "col-start-1 row-start-1 justify-self-start";
const ACTIONS = "col-start-2 row-start-1 md:col-start-3";
const IDENTITY = "col-span-2 grid min-w-0 gap-1 md:col-span-1 md:col-start-2 md:row-start-1";
const META = "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground";
const FACTS = "col-span-2 min-w-0 md:col-start-2";

export function DeviceCard({
  name,
  id,
  status,
  lastSeenAt,
  connectedAt = null,
  version = null,
  closeCode = null,
  closeReason = null,
  details,
  actions,
}: {
  name: string;
  id: string;
  status: DaemonState;
  lastSeenAt: string;
  connectedAt?: string | null;
  version?: string | null;
  closeCode?: number | null;
  closeReason?: string | null;
  details: readonly SummaryRow[];
  actions?: ReactNode;
}) {
  return (
    <div className={ROW}>
      <span className={STATE}>
        <StateBlock state={daemonState(status)} />
      </span>
      <div className={IDENTITY}>
        <TwoLine primary={name} secondary={id} mono heading />
        <div className={META}>
          <span>
            {status === "connected" && connectedAt !== null ? (
              <>
                Connected <RelativeTime value={connectedAt} />
              </>
            ) : (
              <>
                Last seen <RelativeTime value={lastSeenAt} />
              </>
            )}
          </span>
          <DisconnectNote status={status} code={closeCode} reason={closeReason} />
          {version === null ? null : <span>Paseo {version}</span>}
        </div>
      </div>
      {actions === undefined ? null : <div className={ACTIONS}>{actions}</div>}
      <div className={FACTS}>
        <SummaryPanel label={name} rows={details} inline />
      </div>
    </div>
  );
}

function DisconnectNote({
  status,
  code,
  reason,
}: {
  status: DaemonState;
  code: number | null;
  reason: string | null;
}) {
  if (status === "connected" || code === null) return null;
  return <span>Disconnected: {describeDaemonClose(code, reason)}</span>;
}

export function DeviceCardSkeleton({ detailCount }: { detailCount: 2 | 3 }) {
  const facts =
    detailCount === 3 ? ["providers", "profiles", "permissions"] : ["providers", "permissions"];
  return (
    <div aria-busy="true" aria-hidden="true" className={ROW}>
      <Skeleton className={`h-7 w-24 ${STATE}`} />
      <div className={IDENTITY}>
        <Skeleton className="h-5 w-32 max-w-full" />
        <Skeleton className="h-4 w-full max-w-64" />
        <Skeleton className="h-3 w-24 sm:hidden" />
        <Skeleton className="h-4 w-32" />
      </div>
      <div
        className={`grid min-w-0 gap-x-6 gap-y-3 border-t pt-4 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] ${FACTS}`}
      >
        {facts.map((fact) => (
          <div key={fact} className="grid min-w-0 content-start gap-1">
            <Skeleton className="h-4 w-20" />
            {fact === "permissions" ? (
              <div className="grid min-w-0 gap-2">
                <div className="grid gap-1">
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-5 w-4/5" />
                </div>
                <Skeleton className="h-5 w-24" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : (
              <Skeleton className="h-5 w-40 max-w-full" />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
