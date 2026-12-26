import { useSnapshotQuery } from "../../queries/index.js";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft, Braces, FileText } from "lucide-react";
import type { ReactNode } from "react";
import { parseDocument } from "yaml";
import { CopyButton } from "../../components/app/copy-field.js";
import { FailureAlert } from "../../components/app/failure-alert.js";
import { LoadingLine, Spinner } from "../../components/app/loading.js";
import { PageHeader } from "../../components/app/page.js";
import { Section } from "../../components/app/section.js";
import { SegmentedControl, type SegmentedOption } from "../../components/app/segmented-control.js";
import { Button } from "../../components/ui/button.js";
import { SiteHeaderActions } from "../../shell/site-header-actions.js";
import { CodeEditor } from "../../projects/configuration/code-editor.js";
import type { EditorMode } from "../editor-mode.js";
import type { TriggerSnapshot } from "../functions.js";
import { WebhookInvocation } from "../webhook-card.js";
import { IDENTIFIER, TriggerDocumentSchema } from "../configuration/schema.js";
import { webhookSettings } from "../../webhooks/functions.js";
import { TriggerCompatibilityAlert, TriggerRefusalSummary } from "./alerts.js";
import type { TriggerEditorState } from "./state.js";
import { TriggerForm } from "./form.js";
import { EditorPart } from "../editor-part.js";
import { descriptionProp } from "./access-card.js";

export function TriggerEditorHeading({
  title,
  editor,
  onCancel,
}: {
  title: string;
  editor: TriggerEditorState;
  onCancel: () => void;
}) {
  return (
    <>
      <Button variant="ghost" size="sm" className="mb-4 -ml-2.5" onClick={onCancel}>
        <ArrowLeft aria-hidden="true" /> Triggers
      </Button>
      <PageHeader
        title={title}
        status={{
          label: editor.form.enabled ? "Enabled" : "Disabled",
          tone: editor.form.enabled ? "success" : "neutral",
        }}
        {...descriptionProp(editor.description)}
      />
    </>
  );
}

export function editorWebhook({
  mode,
  form,
  yaml,
}: Pick<TriggerEditorState, "mode" | "form" | "yaml">) {
  if (mode === "form") {
    return form.event === "manual.run" && IDENTIFIER.test(form.name)
      ? { triggerName: form.name, enabled: form.enabled }
      : null;
  }
  try {
    const parsed = TriggerDocumentSchema.safeParse(parseDocument(yaml).toJS());
    return parsed.success && parsed.data.on["manual.run"] !== undefined
      ? { triggerName: parsed.data.name, enabled: parsed.data.enabled }
      : null;
  } catch {
    return null;
  }
}

export function TriggerEditorModeSwitch({
  editor,
  legacy,
}: {
  editor: TriggerEditorState;
  legacy: boolean;
}) {
  // Nor is the YAML view a dead segment. A new form that is still blank opens as a draft, and a
  // saved one that cannot serialise has its fields marked. Only the legacy document has a mode
  // that is genuinely unreachable, and its own alert says why.
  const modeOptions: readonly SegmentedOption[] = [
    {
      value: "form",
      label: "Form",
      icon: FileText,
      disabled: legacy || !editor.canEditAsForm,
    },
    { value: "yaml", label: "YAML", icon: Braces },
  ];
  return (
    <SegmentedControl
      label="Editor mode"
      value={editor.mode}
      options={modeOptions}
      onChange={(value) => editor.switchMode(value === "yaml" ? "yaml" : "form")}
    />
  );
}

export function TriggerEditorHeader({
  modeSwitch,
  onCancel,
  saveDisabled,
  saving,
  submitLabel,
}: {
  modeSwitch: ReactNode;
  onCancel: () => void;
  saveDisabled: boolean;
  saving: boolean;
  submitLabel: string;
}) {
  return (
    <SiteHeaderActions>
      {modeSwitch}
      <Button variant="ghost" size="sm" onClick={onCancel}>
        Discard
      </Button>
      <Button
        type="submit"
        form="trigger-editor-form"
        size="sm"
        disabled={saveDisabled}
        aria-busy={saving}
      >
        {saving ? <Spinner /> : null}
        {submitLabel}
      </Button>
    </SiteHeaderActions>
  );
}

export function TriggerEditorAlerts({
  legacy,
  editor,
  saveError,
}: {
  legacy: boolean;
  editor: TriggerEditorState;
  saveError: string | undefined;
}) {
  return (
    <>
      <TriggerCompatibilityAlert
        legacy={legacy}
        advanced={editor.mode === "yaml" && editor.yamlOnly}
        reason={editor.mode === "yaml" ? editor.blocked : undefined}
      />
      {saveError === undefined ? null : (
        <FailureAlert
          title="Trigger not saved"
          error={saveError}
          fallback="Hub couldn't save this trigger."
        />
      )}
      {editor.mode === "form" ? (
        <TriggerRefusalSummary errors={editor.errors} documentError={editor.documentError} />
      ) : null}
    </>
  );
}

export function TriggerEditorFields({
  editor,
  snapshot,
  triggerId,
  legacy,
  addFromService,
}: {
  editor: TriggerEditorState;
  snapshot: TriggerSnapshot;
  triggerId: string | undefined;
  legacy: boolean;
  addFromService: ReactNode;
}) {
  return editor.mode === "yaml" ? (
    <Section>
      <div className="grid h-160 grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-sm border bg-card">
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <span className="truncate font-mono text-xs">trigger.yaml</span>
          <CopyButton label="Trigger YAML" value={editor.yaml} />
        </div>
        <CodeEditor
          value={editor.yaml}
          language="yaml"
          readOnly={!snapshot.canManage || legacy}
          label="Trigger YAML"
          onChange={editor.setYaml}
        />
      </div>
    </Section>
  ) : (
    <TriggerForm
      form={editor.form}
      errors={editor.fieldErrors}
      triggerId={triggerId}
      snapshot={snapshot}
      yaml={editor.yaml}
      addFromService={addFromService}
      onChange={editor.setForm}
    />
  );
}

export function TriggerWebhookCard({
  organizationSlug,
  triggerName,
  enabled,
}: {
  organizationSlug: string;
  triggerName: string;
  enabled: boolean;
}) {
  const load = useServerFn(webhookSettings);
  const settings = useSnapshotQuery({
    queryKey: ["webhooks", "settings", organizationSlug],
    queryFn: () => load(),
  });
  if (settings.status === "pending") {
    return (
      <EditorPart title="Webhook">
        <LoadingLine>Loading webhook address</LoadingLine>
      </EditorPart>
    );
  }
  if (settings.status === "error") {
    return (
      <FailureAlert
        title="Webhook address unavailable"
        error={settings.error}
        fallback="Hub couldn't load the webhook address. Reload the page."
      />
    );
  }
  return (
    <EditorPart title="Webhook">
      <WebhookInvocation
        baseUrl={settings.data.baseUrl}
        triggerName={triggerName}
        enabled={enabled}
      />
    </EditorPart>
  );
}

export function triggerSubmitLabel(mode: EditorMode, creating: boolean) {
  if (mode === "yaml") return "Save YAML";
  return creating ? "Create trigger" : "Save changes";
}
