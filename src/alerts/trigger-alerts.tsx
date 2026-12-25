import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type SyntheticEvent } from "react";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { FormField } from "../components/app/form-field.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { useSnapshotQuery } from "../queries/index.js";
import type { AlertConnection } from "./dashboard.js";
import { destinationDraft, DestinationFields, draftDestination } from "./destination-fields.js";
import type { TriggerAlertSetting } from "./destination.js";
import { saveTriggerAlertSetting, triggerAlertSetting } from "./functions.js";

interface Scope {
  organizationSlug: string;
  triggerId: string;
}

/** A trigger's own alert choice, for people who can change it. */
export function TriggerAlerts(scope: Scope) {
  const load = useServerFn(triggerAlertSetting);
  const snapshot = useSnapshotQuery({
    queryKey: ["trigger-alerts", scope.organizationSlug, scope.triggerId],
    queryFn: () => load({ data: scope }),
  });
  const reload = snapshot.refetch;
  const retry = useCallback(() => {
    reload();
  }, [reload]);
  if (snapshot.status === "pending") return null;
  return (
    <Section title="Alerts">
      {snapshot.status === "success" ? (
        <TriggerAlertsForm scope={scope} {...snapshot.data} />
      ) : (
        <FailureAlert
          title="Alerts not loaded"
          error={snapshot.error}
          fallback="Hub couldn't load this trigger's alerts."
          onRetry={retry}
        />
      )}
    </Section>
  );
}

const MODES = [
  { value: "inherit", label: "Follow the organization setting" },
  { value: "off", label: "No alerts for this trigger" },
  { value: "custom", label: "Send somewhere else" },
] as const;

function useTriggerAlertForm(scope: Scope, setting: TriggerAlertSetting) {
  const [mode, setMode] = useState(setting.mode);
  const [draft, setDraft] = useState(() =>
    destinationDraft(setting.mode === "custom" ? setting.destination : null),
  );
  const queryClient = useQueryClient();
  const command = useServerFn(saveTriggerAlertSetting);
  const save = useMutation({
    mutationFn: command,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["trigger-alerts"] });
      toast({ id: "trigger-alerts-saved", title: "Alerts saved" });
    },
  });
  const changeMode = useCallback((value: string) => {
    const next = MODES.find((candidate) => candidate.value === value)?.value;
    if (next !== undefined) setMode(next);
  }, []);
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      save.mutate({
        data: {
          ...scope,
          setting: mode === "custom" ? { mode, destination: draftDestination(draft) } : { mode },
        },
      });
    },
    [draft, mode, save, scope],
  );
  return { mode, changeMode, draft, setDraft, save, submit };
}

function TriggerAlertsForm({
  scope,
  setting,
  connections,
}: {
  scope: Scope;
  setting: TriggerAlertSetting;
  connections: AlertConnection[];
}) {
  const { mode, changeMode, draft, setDraft, save, submit } = useTriggerAlertForm(scope, setting);
  return (
    <form aria-label="Trigger alerts" onSubmit={submit} className="grid max-w-md gap-4">
      {save.isError || save.data?.status === "error" ? (
        <FailureAlert
          title="Alerts not saved"
          error={save.data}
          fallback="Hub couldn't save this trigger's alerts."
          focusOnArrival
        />
      ) : null}
      <FormField id="trigger-alerts-mode" label="When a run fails" disabled={save.isPending}>
        {(control) => (
          <Select value={mode} onValueChange={changeMode}>
            <SelectTrigger {...control}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODES.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      {mode === "custom" ? (
        <DestinationFields
          id="trigger-alerts"
          draft={draft}
          connections={connections}
          onChange={setDraft}
          disabled={save.isPending}
        />
      ) : null}
      <FormActions>
        <Button type="submit" variant="outline" disabled={save.isPending}>
          Save alerts
        </Button>
      </FormActions>
    </form>
  );
}
