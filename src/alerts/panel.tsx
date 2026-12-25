import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type SyntheticEvent } from "react";
import { FailureAlert, WarningAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { PanelSkeleton } from "../components/app/loading.js";
import { PageHeader } from "../components/app/page.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import { useRouteTenant } from "../projects/context.js";
import { useSnapshotQuery, type Snapshot } from "../queries/index.js";
import type { AlertSettingsView } from "./dashboard.js";
import { DailySummarySettings } from "./daily-summary.js";
import { destinationDraft, DestinationFields, draftDestination } from "./destination-fields.js";
import { alertSettings, saveAlertSettings, sendTestAlert } from "./functions.js";

const DESCRIPTION = "Hear about failed runs and offline daemons without watching Hub.";

export function AlertsPanel() {
  const tenant = useRouteTenant();
  const slug = tenant.organization.slug;
  const load = useServerFn(alertSettings);
  const snapshot = useSnapshotQuery({
    queryKey: ["alert-settings", tenant.organization.id],
    queryFn: () => load({ data: { organizationSlug: slug } }),
  });
  const reload = snapshot.refetch;
  const retry = useCallback(() => {
    reload();
  }, [reload]);
  return (
    <>
      <PageHeader title="Alerts" description={DESCRIPTION} />
      <AlertsBody snapshot={snapshot} slug={slug} onRetry={retry} />
    </>
  );
}

function AlertsBody({
  snapshot,
  slug,
  onRetry,
}: {
  snapshot: Snapshot<AlertSettingsView>;
  slug: string;
  onRetry: () => void;
}) {
  if (snapshot.status === "pending") return <PanelSkeleton />;
  if (snapshot.status === "error") {
    return (
      <FailureAlert
        title="Alerts not loaded"
        error={snapshot.error}
        fallback="Hub couldn't load the alert settings."
        onRetry={onRetry}
      />
    );
  }
  return (
    <>
      <AlertSettings key={slug} slug={slug} view={snapshot.data} />
      <DailySummarySettings
        key={`summary-${slug}-${String(snapshot.data.destination === null)}`}
        slug={slug}
        view={snapshot.data}
      />
    </>
  );
}

function useAlertForm(slug: string, view: AlertSettingsView) {
  const [draft, setDraft] = useState(() => destinationDraft(view.destination));
  const queryClient = useQueryClient();
  const saveCommand = useServerFn(saveAlertSettings);
  const testCommand = useServerFn(sendTestAlert);
  const save = useMutation({
    mutationFn: saveCommand,
    onSuccess: async (result, { data }) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["alert-settings"] });
      toast({
        id: "alerts-saved",
        title: data.destination === null ? "Alerts turned off" : "Alerts saved",
      });
    },
  });
  const test = useMutation({
    mutationFn: testCommand,
    onSuccess: (result) => {
      if (result.status === "ok") toast({ id: "alerts-test", title: "Test alert sent" });
    },
  });
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      test.reset();
      save.mutate({ data: { organizationSlug: slug, destination: draftDestination(draft) } });
    },
    [draft, save, slug, test],
  );
  const sendTest = useCallback(() => {
    save.reset();
    test.mutate({ data: { organizationSlug: slug, destination: draftDestination(draft) } });
  }, [draft, save, slug, test]);
  const turnOff = useCallback(
    () => save.mutate({ data: { organizationSlug: slug, destination: null } }),
    [save, slug],
  );
  return { draft, setDraft, save, test, submit, sendTest, turnOff };
}

function AlertFormFailures({ save, test }: Pick<ReturnType<typeof useAlertForm>, "save" | "test">) {
  return (
    <>
      {save.isError || save.data?.status === "error" ? (
        <FailureAlert
          title="Alerts not saved"
          error={save.data}
          fallback="Hub couldn't save the alert settings."
          focusOnArrival
        />
      ) : null}
      {test.isError || test.data?.status === "error" ? (
        <FailureAlert
          title="Test alert not sent"
          error={test.data}
          fallback="Hub couldn't send the test alert."
          focusOnArrival
        />
      ) : null}
    </>
  );
}

function AlertSettings({ slug, view }: { slug: string; view: AlertSettingsView }) {
  const { draft, setDraft, save, test, submit, sendTest, turnOff } = useAlertForm(slug, view);
  const busy = save.isPending || test.isPending;
  const on = view.destination !== null;
  return (
    <Section
      title={on ? "Alerts are on" : "Alerts are off"}
      description={
        view.permissionAlerts
          ? "Runs that fail, time out or wait for permission, and daemons offline for five minutes."
          : "Runs that fail or time out, and daemons offline for five minutes."
      }
    >
      {view.lastFailure === null ? null : (
        <WarningAlert title="The last alert was not sent">
          {view.lastFailure.message} (<RelativeTime value={view.lastFailure.at} />)
        </WarningAlert>
      )}
      <form aria-label="Alerts" onSubmit={submit} className="grid max-w-md gap-4">
        <AlertFormFailures save={save} test={test} />
        <DestinationFields
          id="alerts"
          draft={draft}
          connections={view.connections}
          onChange={setDraft}
          disabled={busy}
        />
        <FormActions>
          {on ? (
            <Button type="button" variant="outline" onClick={turnOff} disabled={busy}>
              Turn off
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={sendTest} disabled={busy}>
            Send test
          </Button>
          <Button type="submit" disabled={busy}>
            {on ? "Save" : "Turn on"}
          </Button>
        </FormActions>
      </form>
    </Section>
  );
}
