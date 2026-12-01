import { useCallback, useState, type ChangeEvent } from "react";
import { createRoot } from "react-dom/client";
import { useAccountEntryMode } from "../../src/auth/account-entry-mode.js";
import { useApiKeyFormState } from "../../src/auth/api-key-form-state.js";
import { useMemberFlag } from "../../src/home/member-preference.js";

function useRerender() {
  const [renders, setRenders] = useState(0);
  const rerender = useCallback(() => setRenders((count) => count + 1), []);
  return [renders, rerender] as const;
}

function Checklist() {
  const [member, setMember] = useState("member-a");
  const [flag, setFlag] = useMemberFlag(`hub:fixture:${member}`, true);
  const [renders, rerender] = useRerender();
  const toggle = useCallback(() => setFlag(!flag), [flag, setFlag]);
  const switchMember = useCallback(() => setMember("member-b"), []);
  return (
    <section aria-label="Checklist">
      <output aria-label="Checklist open">{String(flag)}</output>
      <output aria-label="Checklist renders">{renders}</output>
      <button type="button" onClick={toggle}>
        Toggle checklist
      </button>
      <button type="button" onClick={switchMember}>
        Switch member
      </button>
      <button type="button" onClick={rerender}>
        Rerender checklist
      </button>
    </section>
  );
}

function AccountMode() {
  const [invitation, setInvitation] = useState("invitation-1");
  const [mode, setMode] = useAccountEntryMode(true, invitation);
  const [renders, rerender] = useRerender();
  const toggle = useCallback(
    () => setMode((current) => (current === "signIn" ? "signUp" : "signIn")),
    [setMode],
  );
  const nextInvitation = useCallback(() => setInvitation("invitation-2"), []);
  return (
    <section aria-label="Account entry">
      <output aria-label="Account mode">{mode}</output>
      <output aria-label="Account renders">{renders}</output>
      <button type="button" onClick={toggle}>
        Toggle account mode
      </button>
      <button type="button" onClick={rerender}>
        Rerender account
      </button>
      <button type="button" onClick={nextInvitation}>
        Next invitation
      </button>
    </section>
  );
}

function ApiKeyDialog() {
  const [open, setOpen] = useState(false);
  const { name, setName, selectedScopes, mode, setMode, updateScope } = useApiKeyFormState(open);
  const [renders, rerender] = useRerender();
  const toggle = useCallback(() => setOpen((current) => !current), []);
  const rename = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
    [setName],
  );
  const addScope = useCallback(() => updateScope("events:send", true), [updateScope]);
  const chooseSigning = useCallback(() => setMode("github"), [setMode]);
  return (
    <section aria-label="API key dialog">
      <output aria-label="Dialog open">{String(open)}</output>
      <output aria-label="Dialog renders">{renders}</output>
      <input aria-label="Key name" value={name} onChange={rename} />
      <output aria-label="Key scopes">{selectedScopes.join(",")}</output>
      <output aria-label="Key mode">{mode}</output>
      <button type="button" onClick={toggle}>
        Toggle dialog
      </button>
      <button type="button" onClick={addScope}>
        Add scope
      </button>
      <button type="button" onClick={chooseSigning}>
        Use signing
      </button>
      <button type="button" onClick={rerender}>
        Rerender dialog
      </button>
    </section>
  );
}

function Fixture() {
  return (
    <>
      <Checklist />
      <AccountMode />
      <ApiKeyDialog />
    </>
  );
}

const container = document.getElementById("root");
if (container === null) throw new Error("Missing root");
createRoot(container).render(<Fixture />);
