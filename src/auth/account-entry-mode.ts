import { useState, useSyncExternalStore } from "react";

const NEVER_NOTIFIES = () => () => undefined;

/**
 * An invitation decides which form opens, and a sign-in request left in the history state
 * overrides it. The history state is read after hydration, so the first render matches the server.
 */
export function useAccountEntryMode(invitationContext: boolean, invitationId: string | undefined) {
  const signInRequested = useSyncExternalStore(
    NEVER_NOTIFIES,
    readInvitationSignInRequest,
    () => false,
  );
  const [mode, setMode] = useState<"signIn" | "signUp">(invitationContext ? "signUp" : "signIn");
  const source =
    invitationContext && invitationId !== undefined
      ? `${invitationId}:${signInRequested}`
      : undefined;
  const [appliedSource, setAppliedSource] = useState<string>();
  if (source !== appliedSource) {
    setAppliedSource(source);
    if (source !== undefined) setMode(signInRequested ? "signIn" : "signUp");
  }
  return [mode, setMode] as const;
}

function readInvitationSignInRequest(): boolean {
  if (typeof window === "undefined") return false;
  const historyState: unknown = window.history.state;
  return (
    historyState !== null &&
    typeof historyState === "object" &&
    Reflect.get(historyState, "paseoInvitationMode") === "sign-in"
  );
}
