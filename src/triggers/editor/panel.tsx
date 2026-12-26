import { useSnapshotQuery } from "../../queries/index.js";
import { getRouteApi } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft } from "lucide-react";
import { useMemo } from "react";
import { FailureAlert } from "../../components/app/failure-alert.js";
import { FormActions } from "../../components/app/form-actions.js";
import { FieldSkeleton } from "../../components/app/form-field.js";
import { Spinner } from "../../components/app/loading.js";
import { PageHeaderSkeleton } from "../../components/app/page.js";
import { Section } from "../../components/app/section.js";
import { Steps } from "../../components/app/steps.js";
import { Button } from "../../components/ui/button.js";
import { useRouteTenant } from "../../projects/context.js";
import { triggerEditorSnapshot, type TriggerSnapshot } from "../functions.js";
import { editorQueryKey } from "../editor-query.js";
import { useSaveTrigger } from "../save-trigger.js";
import { useTurnOffConfirmation } from "../unstarted-runs.js";
import { TemplateGallery } from "../template-gallery.js";
import { ServicePicker } from "../service-picker.js";
import {
  type BrowserTrigger,
  type SaveFailure,
  type TriggerEditorState,
  useTriggerEditorState,
} from "./state.js";
import { EditorPart } from "../editor-part.js";
import { EDITOR_STEPS } from "./event-card.js";
import {
  TriggerEditorAlerts,
  TriggerEditorFields,
  TriggerEditorHeader,
  TriggerEditorHeading,
  TriggerEditorModeSwitch,
  TriggerWebhookCard,
  editorWebhook,
  triggerSubmitLabel,
} from "./header.js";
import { triggerPageTarget } from "../list/table.js";

const triggerEditorRoute = getRouteApi("/_shell/o/$organizationSlug/triggers/$triggerId/edit");

export function TriggerEditorPanel({ triggerId }: { triggerId: string }) {
  const tenant = useRouteTenant();
  const organizationSlug = tenant.organization.slug;
  const search = triggerEditorRoute.useSearch();
  const snapshot = useEditorSnapshot(organizationSlug, triggerId);
  const navigate = triggerEditorRoute.useNavigate();
  const listTarget = triggerPageTarget(organizationSlug, search, search.cursor);
  const save = useSaveTrigger(organizationSlug, {
    onSaved: () => navigate(listTarget),
    refuse: snapshot.refuse,
  });
  if (snapshot.status === "pending") return <TriggerEditorSkeleton />;
  if (snapshot.status === "error") {
    return <TriggerLoadError error={snapshot.error} onRetry={snapshot.refetch} />;
  }
  const data = snapshot.data;
  const trigger = triggerId === "new" ? null : data.triggers.find(({ id }) => id === triggerId);
  if (trigger === undefined) {
    return (
      <FailureAlert
        title="Trigger not found"
        error={null}
        fallback="This trigger no longer exists. Return to the trigger list and choose another one."
      />
    );
  }
  const returnToList = () => void navigate(listTarget);
  return (
    <TriggerEditor
      key={trigger?.id ?? "new"}
      trigger={trigger}
      snapshot={data}
      saving={save.isPending}
      saveFailure={save.data?.status === "error" ? save.data.error : undefined}
      onCancel={returnToList}
      onSave={(yaml) =>
        save.mutate({
          data: {
            organizationSlug,
            ...(trigger?.id === undefined ? {} : { triggerId: trigger.id }),
            yaml,
          },
        })
      }
    />
  );
}

/**
 * The snapshot carries what only a manager may see, so each visit asks the server again and
 * nothing outlives the editor. A refusal is final until the reader retries.
 */
function useEditorSnapshot(organizationSlug: string, triggerId: string) {
  const load = useServerFn(triggerEditorSnapshot);
  return useSnapshotQuery({
    queryKey: editorQueryKey(organizationSlug, triggerId),
    queryFn: ({ signal }) => load({ data: { organizationSlug, triggerId }, signal }),
    gcTime: 0,
    withholdAfterRefusal: true,
    retry: (failureCount, message) => message === null && failureCount < 2,
  });
}

export function TriggerLoadError({
  error,
  onRetry,
}: {
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <FailureAlert
      title="Triggers unavailable"
      error={error}
      fallback="Hub couldn't load this organization's triggers."
      onRetry={onRetry}
      page
    />
  );
}

interface TriggerEditorProps {
  trigger: BrowserTrigger | null;
  snapshot: TriggerSnapshot;
  saving: boolean;
  saveFailure: SaveFailure | undefined;
  onCancel: () => void;
  onSave: (yaml: string) => void;
}

function TriggerEditor({
  trigger,
  snapshot,
  saving,
  saveFailure,
  onCancel,
  onSave,
}: TriggerEditorProps) {
  const legacy = trigger?.format === "legacy_multistep";
  const turnOff = useTurnOffConfirmation(snapshot.organization.slug, trigger, onSave);
  const editor = useTriggerEditorState({
    trigger,
    snapshot,
    legacy,
    saveFailure,
    onSave: turnOff.save,
  });
  const webhook = useMemo(
    () =>
      editorWebhook({
        mode: editor.mode,
        form: editor.form,
        yaml: editor.yaml,
      }),
    [editor.mode, editor.form, editor.yaml],
  );
  const title = trigger === null ? "New trigger" : trigger.name;
  const submitLabel = triggerSubmitLabel(editor.mode, trigger === null);
  const saveDisabled = saving || !snapshot.canManage || legacy || editor.invalidDocument;
  const modeSwitch = <TriggerEditorModeSwitch editor={editor} legacy={legacy} />;
  return (
    <>
      <TriggerEditorHeader
        modeSwitch={modeSwitch}
        onCancel={onCancel}
        saveDisabled={saveDisabled}
        saving={saving}
        submitLabel={submitLabel}
      />
      <TriggerEditorHeading title={title} editor={editor} onCancel={onCancel} />
      <div className="grid">
        <div className="mb-6 grid gap-6 sm:empty:hidden">
          <TriggerEditorAlerts legacy={legacy} editor={editor} saveError={saveFailure?.message} />
          <div className="sm:hidden">{modeSwitch}</div>
        </div>
        <EditorStarters trigger={trigger} editor={editor} snapshot={snapshot} />
        <EditorBody
          {...{ editor, snapshot, trigger, legacy, onCancel, saveDisabled, saving, submitLabel }}
          webhook={webhook}
        />
        {turnOff.dialog}
      </div>
    </>
  );
}

function EditorBody({
  editor,
  snapshot,
  trigger,
  legacy,
  webhook,
  ...actions
}: {
  editor: TriggerEditorState;
  snapshot: TriggerSnapshot;
  trigger: BrowserTrigger | null;
  legacy: boolean;
  webhook: ReturnType<typeof editorWebhook>;
  onCancel: () => void;
  saveDisabled: boolean;
  saving: boolean;
  submitLabel: string;
}) {
  return (
    <form id="trigger-editor-form" noValidate className="grid" onSubmit={editor.submit}>
      <TriggerEditorFields
        editor={editor}
        snapshot={snapshot}
        triggerId={trigger?.id}
        legacy={legacy}
        addFromService={<AddFromService trigger={trigger} editor={editor} snapshot={snapshot} />}
      />
      {webhook === null ? null : (
        <TriggerWebhookCard
          organizationSlug={snapshot.organization.slug}
          triggerName={webhook.triggerName}
          enabled={webhook.enabled}
        />
      )}
      <EditorFormActions {...actions} />
    </form>
  );
}

function EditorFormActions({
  onCancel,
  saveDisabled,
  saving,
  submitLabel,
}: {
  onCancel: () => void;
  saveDisabled: boolean;
  saving: boolean;
  submitLabel: string;
}) {
  return (
    <FormActions pinned>
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" disabled={saveDisabled} aria-busy={saving}>
        {saving ? <Spinner /> : null}
        {submitLabel}
      </Button>
    </FormActions>
  );
}

/** The ways to fill a trigger in: templates for a new one, and additions from the catalog. */
function EditorStarters({
  trigger,
  editor,
  snapshot,
}: {
  trigger: BrowserTrigger | null;
  editor: TriggerEditorState;
  snapshot: TriggerSnapshot;
}) {
  return (
    <>
      <NewTriggerTemplates trigger={trigger} editor={editor} snapshot={snapshot} />
      {editor.mode === "yaml" ? (
        <Section>
          <AddFromService trigger={trigger} editor={editor} snapshot={snapshot} />
        </Section>
      ) : null}
    </>
  );
}

function AddFromService({
  trigger,
  editor,
  snapshot,
}: {
  trigger: BrowserTrigger | null;
  editor: TriggerEditorState;
  snapshot: TriggerSnapshot;
}) {
  // A legacy document cannot be edited, so nothing can be added to it.
  if (!snapshot.canManage || trigger?.format === "legacy_multistep") return null;
  return (
    <ServicePicker
      yaml={editor.insertSource}
      storedKeys={snapshot.storedKeys}
      onInsert={editor.insertYaml}
    />
  );
}

/** Templates are a way to start, so only an unsaved trigger in the form offers them. */
function NewTriggerTemplates({
  trigger,
  editor,
  snapshot,
}: {
  trigger: BrowserTrigger | null;
  editor: TriggerEditorState;
  snapshot: TriggerSnapshot;
}) {
  const storedKeys = useMemo(
    () => snapshot.storedKeys.map(({ name }) => name),
    [snapshot.storedKeys],
  );
  const host = useMemo(
    () => ({
      organizationSlug: snapshot.organization.slug,
      daemons: snapshot.daemons,
    }),
    [snapshot.organization.slug, snapshot.daemons],
  );
  if (trigger !== null || editor.mode !== "form") return null;
  return (
    <TemplateGallery
      form={editor.form}
      connections={snapshot.connections}
      storedKeys={storedKeys}
      host={host}
      onChange={editor.setForm}
      onFilled={editor.openTemplate}
    />
  );
}

/**
 * The trigger editor before the snapshot arrives. The back link, the step titles, and the page
 * description are the same every time, so they render for real; only the trigger's own name and
 * field values are placeholders.
 */
function TriggerEditorSkeleton() {
  return (
    <div aria-busy="true">
      <Button variant="ghost" size="sm" className="mb-4 -ml-2.5" disabled>
        <ArrowLeft aria-hidden="true" /> Triggers
      </Button>
      <PageHeaderSkeleton />
      <Section>
        <div className="grid gap-4 sm:grid-cols-2">
          <FieldSkeleton />
          <FieldSkeleton />
        </div>
      </Section>
      <Steps>
        {Object.values(EDITOR_STEPS).map((step) => (
          <EditorPart key={step.title} title={step.title}>
            <div className="grid gap-4 sm:grid-cols-2">
              <FieldSkeleton />
              <FieldSkeleton />
            </div>
          </EditorPart>
        ))}
      </Steps>
    </div>
  );
}
