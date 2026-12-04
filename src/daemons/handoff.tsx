/* oxlint-disable typescript-eslint/no-unsafe-type-assertion -- the generated route type cannot express a server-resolved organization slug */
import { useSnapshotQuery, type Snapshot } from "../queries/index.js";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect, useState } from "react";
import { AuthCard, AuthLayout } from "../components/app/auth-layout.js";
import { CopyField } from "../components/app/copy-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { NewTabHint } from "../components/app/new-tab-hint.js";
import { Button } from "../components/ui/button.js";
import { daemonList, type BrowserDaemon, type BrowserDaemonList } from "./functions.js";
import { daemonsQueryKey } from "./status.js";

const POLL_INTERVAL_MS = 2_000;

export const DAEMON_DOCS_URL = "https://paseo.sh/docs/hub/daemons";

/**
 * The origin `paseo hub login` resolves to when it is given no argument (`DEFAULT_HUB_ORIGIN` in
 * the CLI). Every other Hub has to be named on the command line, so the argument is omitted only
 * when this Hub is that one — no deployment flag, and nothing to configure per instance.
 */
const HOSTED_HUB_ORIGIN = "https://hub.paseo.sh";

/**
 * What a daemon enrolled without `hub.execute` needs run on it before Hub can launch anything.
 * The CLI's login asks for that permission with a default of No, so this is the common case.
 */
export const GRANT_EXECUTE_COMMAND = "paseo hub permissions grant hub.execute";

/** The exact command to paste into a terminal on the machine that will run the agents. */
export function daemonLoginCommand(origin: string): string {
  return origin === HOSTED_HUB_ORIGIN ? "paseo hub login" : `paseo hub login ${origin}`;
}

/**
 * Where both ways out of the handoff land: the organization's Home, whose checklist carries on
 * from here. Projects are a legacy runtime detail and are not part of onboarding.
 */
export function organizationHomeRoute(organizationSlug: string): string {
  return `/o/${organizationSlug}/home`;
}

/**
 * What the operator is waiting on, decided outside React so every state has a name and a test.
 * A link that has already been made outranks a failed poll: a success is never taken back
 * because the next request timed out.
 */
export type DaemonLink =
  | { state: "checking" }
  | { state: "waiting" }
  | { state: "failed"; message: string }
  | { state: "linked"; slug: string; canRunAgents: boolean };

export function daemonLink(snapshot: Snapshot<BrowserDaemonList>): DaemonLink {
  if (snapshot.status === "pending") return { state: "checking" };
  if (snapshot.status === "error")
    return {
      state: "failed",
      message: snapshot.error ?? "Hub didn't answer. Check your connection, then check again.",
    };
  const live = snapshot.data.daemons.filter(
    (daemon) => daemon.status === "active" && daemon.presence === "connected",
  );
  const connected = live.find(canRunAgents) ?? live[0];
  return connected === undefined
    ? { state: "waiting" }
    : { state: "linked", slug: connected.slug, canRunAgents: canRunAgents(connected) };
}

function canRunAgents(daemon: BrowserDaemon): boolean {
  return daemon.permissions.includes("hub.execute");
}

/** How long the handoff waits before it lists what to check. */
const STALLED_AFTER_MS = 20_000;

function useStalled(waiting: boolean): boolean {
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setStalled(true), STALLED_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setStalled(false);
    };
  }, [waiting]);
  return stalled;
}

/**
 * The step between app setup and the dashboard. App onboarding is already complete on the server
 * by the time this renders, so the terminal's own browser tab reaches the CLI authorization page
 * instead of being sent back into setup — this screen is a client-side phase, not a gate.
 */
export function DaemonHandoffEntry({
  accountId,
  organizationId,
  organizationSlug,
  onContinue,
}: {
  accountId: string;
  organizationId: string;
  organizationSlug: string;
  onContinue: () => void;
}) {
  const load = useServerFn(daemonList);
  const snapshot = useSnapshotQuery({
    queryKey: daemonsQueryKey(accountId, organizationId),
    queryFn: () => load({ data: { organizationSlug } }),
    refetchInterval: POLL_INTERVAL_MS,
  });
  const retry = snapshot.refetch;
  const link = daemonLink(snapshot);
  const stalled = useStalled(link.state === "waiting");
  const navigate = useNavigate();
  /**
   * Connecting and skipping end the same way: at organization Home. The route has to be
   * committed before the phase is dropped — dropping it first would render the dashboard at
   * whatever URL onboarding happens to be standing on, and flash the project list on the way.
   */
  const leave = useCallback(() => {
    void (async () => {
      await navigate({ to: organizationHomeRoute(organizationSlug) as never });
      onContinue();
    })();
  }, [navigate, onContinue, organizationSlug]);
  return (
    <DaemonHandoffView
      link={link}
      stalled={stalled}
      // The address the operator reached this Hub at is the address their daemon has to be told.
      // Only a click in app setup reaches this step, so there is no server render to guard.
      command={daemonLoginCommand(window.location.origin)}
      onRetry={retry}
      onContinue={leave}
    />
  );
}

export function DaemonHandoffView({
  link,
  stalled,
  command,
  onRetry,
  onContinue,
}: {
  link: DaemonLink;
  /** True once the daemon has been awaited long enough to list what to check. */
  stalled: boolean;
  command: string;
  onRetry: () => void;
  onContinue: () => void;
}) {
  if (link.state === "linked") return <ConnectedCard link={link} onContinue={onContinue} />;
  return (
    <AuthLayout width="md">
      <AuthCard
        title="Connect a daemon"
        description="Hub runs your workflows on daemons you own. Run this on the machine where your code lives:"
      >
        <CopyField label="Command" value={command} />
        <p className="text-sm text-muted-foreground">
          Your terminal signs you in, connects this daemon, and offers to set up a starter workflow.
        </p>
        <LinkProgress link={link} onRetry={onRetry} />
        {stalled && link.state === "waiting" ? <WaitingChecks /> : null}
        <Button variant="ghost" onClick={onContinue}>
          Do this later
        </Button>
      </AuthCard>
    </AuthLayout>
  );
}

/**
 * A daemon that logs in without `hub.execute` is connected but cannot start anything, so the
 * screen says so here and gives the command, rather than leaving it for the Daemons page.
 */
function ConnectedCard({
  link,
  onContinue,
}: {
  link: Extract<DaemonLink, { state: "linked" }>;
  onContinue: () => void;
}) {
  const ready = link.canRunAgents;
  return (
    <AuthLayout width="md">
      <AuthCard
        title="Daemon connected"
        description={
          ready
            ? `${link.slug} is connected to this Hub. Finish the starter workflow in your terminal whenever you're ready.`
            : `${link.slug} is connected, but it can't run agents yet. Run this on that machine to allow it:`
        }
        descriptionRole="status"
      >
        {ready ? null : <CopyField label="Command" value={GRANT_EXECUTE_COMMAND} />}
        <Button onClick={onContinue}>Continue</Button>
      </AuthCard>
    </AuthLayout>
  );
}

function WaitingChecks() {
  return (
    <div className="grid gap-2 text-sm text-muted-foreground">
      <p>Still waiting? Check that:</p>
      <ul className="grid list-disc gap-1 pl-5">
        <li>You ran the command on the machine where your agents run.</li>
        <li>The Paseo CLI is installed on that machine.</li>
        <li>That machine can reach this Hub over the network.</li>
        <li>You approved the sign-in in the browser tab the command opened.</li>
      </ul>
      <p>
        <a
          href={DAEMON_DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className="text-link underline underline-offset-2"
        >
          Daemon setup guide
          <NewTabHint />
        </a>
      </p>
    </div>
  );
}

/**
 * Waiting is the ordinary case and reads as a quiet status line. A failed check is the one thing
 * the operator can act on here, so it gets an alert and its own retry — the command stays on
 * screen either way, because nothing about it has changed.
 */
function LinkProgress({ link, onRetry }: { link: DaemonLink; onRetry: () => void }) {
  if (link.state === "failed") {
    return (
      <FailureAlert
        title="Hub couldn't check for daemons"
        error={link.message}
        fallback="Hub didn't answer. Check your connection, then check again."
        onRetry={onRetry}
      />
    );
  }
  return (
    <LoadingLine>
      {link.state === "checking" ? "Checking for daemons…" : "Waiting for a daemon to connect…"}
    </LoadingLine>
  );
}
