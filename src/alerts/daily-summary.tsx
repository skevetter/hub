import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type ChangeEvent, type SyntheticEvent } from "react";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { Combobox } from "../components/app/combobox.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { FormField } from "../components/app/form-field.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { TIMEZONES } from "../triggers/schedule/timezones.js";
import type { AlertSettingsView } from "./dashboard.js";
import { saveSummarySettings, sendSummaryNow } from "./functions.js";
import { DEFAULT_SUMMARY_TIME, type SummarySettings } from "./summary.js";

function initialDraft(summary: SummarySettings | null): SummarySettings {
  return (
    summary ?? {
      enabled: false,
      time: DEFAULT_SUMMARY_TIME,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }
  );
}

function useSummaryForm(slug: string, view: AlertSettingsView) {
  const [draft, setDraft] = useState(() => initialDraft(view.summary));
  const queryClient = useQueryClient();
  const saveCommand = useServerFn(saveSummarySettings);
  const sendCommand = useServerFn(sendSummaryNow);
  const save = useMutation({
    mutationFn: saveCommand,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["alert-settings"] });
      toast({ id: "summary-saved", title: "Daily summary saved" });
    },
  });
  const send = useMutation({
    mutationFn: sendCommand,
    onSuccess: (result) => {
      if (result.status === "ok") toast({ id: "summary-sent", title: "Summary sent" });
    },
  });
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      send.reset();
      save.mutate({ data: { organizationSlug: slug, summary: draft } });
    },
    [draft, save, send, slug],
  );
  const sendNow = useCallback(() => {
    save.reset();
    send.mutate({ data: { organizationSlug: slug } });
  }, [save, send, slug]);
  return { draft, setDraft, save, send, submit, sendNow };
}

type SummaryForm = ReturnType<typeof useSummaryForm>;

function SummaryFailures({ save, send }: Pick<SummaryForm, "save" | "send">) {
  return (
    <>
      {save.isError || save.data?.status === "error" ? (
        <FailureAlert
          title="Daily summary not saved"
          error={save.data}
          fallback="Hub couldn't save the daily summary."
          focusOnArrival
        />
      ) : null}
      {send.isError || send.data?.status === "error" ? (
        <FailureAlert
          title="Summary not sent"
          error={send.data}
          fallback="Hub couldn't send the summary."
          focusOnArrival
        />
      ) : null}
    </>
  );
}

function SummaryFields({
  draft,
  setDraft,
  disabled,
}: Pick<SummaryForm, "draft" | "setDraft"> & { disabled: boolean }) {
  const setEnabled = useCallback(
    (enabled: boolean) => setDraft({ ...draft, enabled }),
    [draft, setDraft],
  );
  const setTime = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, time: event.target.value }),
    [draft, setDraft],
  );
  const setTimezone = useCallback(
    (option: { value: string }) => setDraft({ ...draft, timezone: option.value }),
    [draft, setDraft],
  );
  return (
    <>
      <CheckboxField
        id="summary-enabled"
        label="Send a daily summary"
        checked={draft.enabled}
        onChange={setEnabled}
        disabled={disabled}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="summary-time" label="Time" disabled={disabled}>
          {(control) => (
            <Input {...control} type="time" value={draft.time} onChange={setTime} required />
          )}
        </FormField>
        <FormField id="summary-timezone" label="Timezone" disabled={disabled}>
          {(control) => (
            <Combobox
              {...control}
              value={draft.timezone}
              options={TIMEZONES}
              placeholder="Choose timezone"
              empty="No timezones found."
              onChange={setTimezone}
            />
          )}
        </FormField>
      </div>
    </>
  );
}

export function DailySummarySettings({ slug, view }: { slug: string; view: AlertSettingsView }) {
  const { draft, setDraft, save, send, submit, sendNow } = useSummaryForm(slug, view);
  const unavailable = view.destination === null;
  const disabled = save.isPending || send.isPending;
  return (
    <Section
      title="Daily summary"
      description={
        unavailable
          ? "Turn alerts on first. The summary goes to the same destination."
          : "One message a day: the last 24 hours of runs, their cost and what needs you."
      }
    >
      {unavailable ? null : (
        <form aria-label="Daily summary" onSubmit={submit} className="grid max-w-md gap-4">
          <SummaryFailures save={save} send={send} />
          <SummaryFields draft={draft} setDraft={setDraft} disabled={disabled} />
          <FormActions>
            <Button type="button" variant="outline" onClick={sendNow} disabled={disabled}>
              Send now
            </Button>
            <Button type="submit" disabled={disabled}>
              Save summary
            </Button>
          </FormActions>
        </form>
      )}
    </Section>
  );
}
