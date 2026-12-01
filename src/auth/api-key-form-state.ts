import { useCallback, useState } from "react";
import type { ApiKeyScope } from "./api-key-contract.js";

/** The fields of the create-key dialog. Closing the dialog drops everything typed into it. */
export function useApiKeyFormState(open: boolean) {
  const [mode, setMode] = useState("bearer");
  const [name, setName] = useState("");
  const [actorOverride, setActorOverride] = useState<string>();
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>([]);
  const [scopeError, setScopeError] = useState<string>();
  const [validationError, setValidationError] = useState<string>();
  const updateScope = useCallback((scope: ApiKeyScope, checked: boolean) => {
    setSelectedScopes((scopes) =>
      checked ? [...scopes, scope] : scopes.filter((value) => value !== scope),
    );
  }, []);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setMode("bearer");
      setName("");
      setActorOverride(undefined);
      setSelectedScopes([]);
      setScopeError(undefined);
      setValidationError(undefined);
    }
  }
  return {
    mode,
    setMode,
    name,
    setName,
    actorOverride,
    setActorOverride,
    selectedScopes,
    updateScope,
    scopeError,
    setScopeError,
    validationError,
    setValidationError,
  };
}
