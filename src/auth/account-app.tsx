import { Navigate } from "@tanstack/react-router";
import { parseExecutionLinkId } from "../agent-executions/link.js";
import { useSnapshotQuery } from "../queries/index.js";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useMemo, useState, useSyncExternalStore, type ComponentProps } from "react";
import { accountState } from "./functions.js";
import { DaemonHandoffEntry } from "../daemons/handoff.js";
import { AccountEntry, InvitationEntry, OrganizationGate } from "./account-entry.js";
import { FailedEntry, LoadingEntry, UnavailableInvitation } from "./account-states.js";
import { DashboardShell } from "../shell/dashboard-shell.js";
import {
  ShellFrameFailed,
  ShellFrameSkeleton,
  useFramedRoute,
} from "../shell/shell-frame-skeleton.js";
import { InstanceSetupEntry } from "./instance-setup-entry.js";
import { AppSetupEntry } from "../provider-applications/panel.js";
import { PasswordChangeEntry } from "./password-change.js";
import { EmailVerificationResult, PasswordResetEntry } from "./account-recovery.js";
import type { AccountState } from "./organization-contract.js";
import { readerChange } from "./reader-cache.js";

export function AccountApp() {
  const reloading = useSyncExternalStore(
    readerChange.subscribe,
    readerChange.getSnapshot,
    readerChange.getSnapshot,
  );
  if (reloading) return <LoadingEntry />;
  const authCallback = readAuthCallback();
  if (authCallback !== undefined) return <AuthCallbackEntry callback={authCallback} />;
  return <AccountApplication />;
}

function AccountApplication() {
  const loadAccount = useServerFn(accountState);
  const search =
    typeof window === "undefined" ? undefined : new URLSearchParams(window.location.search);
  const invitation = search?.get("invitation") ?? undefined;
  const account = useSnapshotQuery({
    queryKey: ["account", invitation],
    queryFn: () => loadAccount({ data: invitation === undefined ? {} : { invitation } }),
  });
  // A retry from the error state reads as pending until it answers. Keep the card on screen
  // meanwhile so the button the user pressed does not vanish under their focus.
  const [failure, setFailure] = useState<string | null>(null);
  const { refetch } = account;
  // The click event must not reach refetch as its options.
  const retry = useCallback(() => refetch(), [refetch]);
  if (account.status === "error") {
    const message =
      account.error ??
      "Hub did not receive your account state. Check your connection and try again.";
    if (failure !== message) setFailure(message);
  }
  if (account.status === "success") {
    if (failure !== null) setFailure(null);
    return <ResolvedAccount state={account.data} search={search} />;
  }
  if (failure === null) return <PendingEntry />;
  return <FailedAccount message={failure} retrying={account.isFetching} onRetry={retry} />;
}

/** Like the wait before it, the failure keeps the dashboard's frame for a URL that can only be a dashboard page. */
function FailedAccount(props: ComponentProps<typeof FailedEntry>) {
  return useFramedRoute() ? <ShellFrameFailed {...props} /> : <FailedEntry {...props} />;
}

/**
 * The account is unknown. A URL that can only be a dashboard page gets the dashboard's frame, so
 * the first paint is the page being asked for; any other URL gets the neutral entry, which
 * claims nothing about who is signed in.
 */
function PendingEntry() {
  return useFramedRoute() ? <ShellFrameSkeleton /> : <LoadingEntry />;
}

function ResolvedAccount({
  state,
  search,
}: {
  state: AccountState;
  search: URLSearchParams | undefined;
}) {
  // App onboarding is complete on the server before the tab-only handoff starts.
  const [handoff, setHandoff] = useState(false);
  const enterHandoff = useCallback(() => setHandoff(true), []);
  const leaveHandoff = useCallback(() => setHandoff(false), []);
  if (handoff && (state.status === "appSetupRequired" || state.status === "active")) {
    return (
      <DaemonHandoffEntry
        accountId={state.account.id}
        organizationId={state.organization.id}
        organizationSlug={state.organization.slug}
        onContinue={leaveHandoff}
      />
    );
  }
  if (state.status === "instanceSetupRequired") return <InstanceSetupEntry />;
  if (state.status === "passwordChangeRequired")
    return <PasswordChangeEntry account={state.account} />;
  const execution = resumeExecution(state, search);
  if (execution !== undefined) return execution;
  if (state.status === "appSetupRequired") {
    return <AppSetupEntry organizationId={state.organization.id} onLeft={enterHandoff} />;
  }
  return <OrganizationEntry state={state} />;
}

function OrganizationEntry({
  state,
}: {
  state: Extract<AccountState, { status: "signedOut" | "organizationRequired" | "active" }>;
}) {
  if (state.invitationUnavailable === true) {
    return <UnavailableInvitation message="This invitation is unavailable." />;
  }
  if (state.status === "signedOut") return <AccountEntry account={state} />;
  if (state.invitation !== undefined) {
    return <InvitationEntry account={state} invitation={state.invitation} />;
  }
  if (state.status === "organizationRequired") return <OrganizationGate account={state} />;
  return <DashboardShell account={state} />;
}

function resumeExecution(state: AccountState, search: URLSearchParams | undefined) {
  if (state.status === "signedOut" || search === undefined) return undefined;
  const id = parseExecutionLinkId(search.get("openExecution"));
  if (id === undefined) return undefined;
  return <ResumeExecution id={id} />;
}

function ResumeExecution({ id }: { id: string }) {
  const params = useMemo(() => ({ executionId: id }), [id]);
  return <Navigate to="/open/executions/$executionId" params={params} reloadDocument replace />;
}

type AuthCallback =
  | { kind: "email-verification"; error?: string }
  | { kind: "password-reset"; token?: string; error?: string };

function AuthCallbackEntry({ callback }: { callback: AuthCallback }) {
  if (callback.kind === "email-verification") {
    return (
      <EmailVerificationResult
        {...(callback.error === undefined ? {} : { error: callback.error })}
      />
    );
  }
  return (
    <PasswordResetEntry
      {...(callback.token === undefined ? {} : { token: callback.token })}
      {...(callback.error === undefined ? {} : { callbackError: callback.error })}
    />
  );
}

function readAuthCallback(): AuthCallback | undefined {
  if (typeof window === "undefined") return undefined;
  const search = new URLSearchParams(window.location.search);
  const error = search.get("error") ?? undefined;
  if (search.get("auth") === "email-verification") {
    return { kind: "email-verification", ...(error === undefined ? {} : { error }) };
  }
  if (search.get("auth") === "password-reset") {
    const token = search.get("token") ?? undefined;
    return {
      kind: "password-reset",
      ...(token === undefined ? {} : { token }),
      ...(error === undefined ? {} : { error }),
    };
  }
  return undefined;
}
