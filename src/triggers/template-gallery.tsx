import { useCallback, useMemo, useState, type ReactNode } from "react";

import { RecordList, RecordRow } from "../components/app/record-list.js";
import { Disclosure } from "../components/app/disclosure.js";
import { Section } from "../components/app/section.js";
import { TwoLine } from "../components/app/two-line.js";
import { Button } from "../components/ui/button.js";
import { findService } from "../services/catalog.js";
import type { TriggerFormValue } from "./configuration/editor.js";
import {
  applyTriggerTemplate,
  missingTemplateProvider,
  serviceTemplateReady,
  serviceTemplateYaml,
  TEMPLATE_GALLERY,
  templateName,
  type GalleryEntry,
  type TemplateContext,
} from "./configuration/templates.js";
import type { TemplateValues, WorkflowTemplate } from "./configuration/workflow-templates.js";
import { TemplateDialog } from "./template-dialog.js";
import type { TemplateHost } from "./template-models.js";

/** Enough to choose from without pushing the form off the screen. */
const SHOWN_FIRST = 4;

/** Ready-made starting points for a new trigger. Picking one fills the editor. */
export function TemplateGallery({
  form,
  connections,
  storedKeys,
  host,
  onChange,
  onFilled,
}: {
  form: TriggerFormValue;
  connections: TemplateContext["connections"];
  storedKeys: TemplateContext["storedKeys"];
  host: TemplateHost;
  onChange: (form: TriggerFormValue) => void;
  onFilled: (yaml: string) => void;
}) {
  const [asking, setAsking] = useState<WorkflowTemplate>();
  const context = useTemplateContext(connections, storedKeys);
  const [all, setAll] = useState(false);
  const toggleAll = useCallback(() => setAll((shown) => !shown), []);
  const use = useCallback(
    (entry: GalleryEntry) => {
      if (entry.kind === "workflow") setAsking(entry.template);
      else if (entry.kind === "service") {
        onFilled(serviceTemplateYaml(form, entry.template, context()));
      } else onChange(applyTriggerTemplate(form, entry.template, context()));
    },
    [form, context, onChange, onFilled],
  );
  const close = useCallback(() => setAsking(undefined), []);
  // The editor may stay in the form, which keeps this gallery mounted, so close the dialog here.
  const { open, setOpen, fill } = useFoldAfterFilling(close, onFilled);
  const ready = serviceTemplateReady(form);
  return (
    <Folded open={open} onOpenChange={setOpen}>
      <TemplateRows
        shown={all}
        connections={connections}
        storedKeys={storedKeys}
        ready={ready}
        onUse={use}
      />
      <ShowAll shown={all} onToggle={toggleAll} />
      {asking === undefined ? null : (
        <AskingDialog
          template={asking}
          form={form}
          context={context()}
          host={host}
          onClose={close}
          onFilled={fill}
        />
      )}
    </Folded>
  );
}

/** A filled template folds the list away, so the reader lands on the form it filled. */
function useFoldAfterFilling(close: () => void, onFilled: (yaml: string) => void) {
  const [open, setOpen] = useState(false);
  const fill = useCallback(
    (yaml: string) => {
      close();
      setOpen(false);
      onFilled(yaml);
    },
    [close, onFilled],
  );
  return { open, setOpen, fill };
}

/** Closed until wanted, so a new trigger opens on the form. */
function Folded({
  open,
  onOpenChange: setOpen,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Section>
      <Disclosure
        id="trigger-templates"
        title="Start from a template"
        description="Fix failing CI, review a pull request, and more."
        open={open}
        onOpenChange={setOpen}
      >
        {children}
      </Disclosure>
    </Section>
  );
}

function TemplateRows({
  shown,
  connections,
  storedKeys,
  ready,
  onUse,
}: {
  shown: boolean;
  connections: TemplateContext["connections"];
  storedKeys: TemplateContext["storedKeys"];
  ready: boolean;
  onUse: (entry: GalleryEntry) => void;
}) {
  return (
    <RecordList label="Trigger templates">
      {TEMPLATE_GALLERY.slice(0, shown ? undefined : SHOWN_FIRST).map((entry) => (
        <TemplateRow
          key={entry.template.id}
          entry={entry}
          description={describe(entry, { connections, storedKeys, ready })}
          disabled={entry.kind === "service" && !ready}
          onUse={onUse}
        />
      ))}
    </RecordList>
  );
}

function ShowAll({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={onToggle} aria-expanded={shown}>
      {shown ? "Show fewer templates" : `Show all ${String(TEMPLATE_GALLERY.length)} templates`}
    </Button>
  );
}

/** The chosen template's questions, starting from what the editor already knows. */
function AskingDialog({
  template,
  form,
  context,
  host,
  onClose,
  onFilled,
}: {
  template: WorkflowTemplate;
  form: TriggerFormValue;
  context: TemplateContext;
  host: TemplateHost;
  onClose: () => void;
  onFilled: (yaml: string) => void;
}) {
  return (
    <TemplateDialog
      template={template}
      defaults={templateDefaults(form, context)}
      name={templateName(form.name, template.id)}
      host={host}
      onClose={onClose}
      onFilled={onFilled}
    />
  );
}

function useTemplateContext(
  connections: TemplateContext["connections"],
  storedKeys: TemplateContext["storedKeys"],
) {
  return useCallback(
    () => ({
      connections,
      storedKeys,
      timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    [connections, storedKeys],
  );
}

/** What the editor and the organization already know, offered as each field's starting value. */
function templateDefaults(form: TriggerFormValue, context: TemplateContext): TemplateValues {
  const only = (provider: string) => {
    const found = context.connections.filter((entry) => entry.provider === provider);
    return found.length === 1 ? (found[0]?.slug ?? "") : "";
  };
  return {
    DAEMON: form.daemon,
    CWD: form.cwd,
    BASE_BRANCH: "main",
    CONNECTION: only("github"),
    SLACK_CONNECTION: only("slack"),
    TIMEZONE: context.timezone,
  };
}

function TemplateRow({
  entry,
  description,
  disabled,
  onUse,
}: {
  entry: GalleryEntry;
  description: string;
  disabled: boolean;
  onUse: (entry: GalleryEntry) => void;
}) {
  const { title } = entry.template;
  const use = useCallback(() => onUse(entry), [onUse, entry]);
  const actions = useMemo(
    () => (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Use template: ${title}`}
        onClick={use}
        disabled={disabled}
      >
        Use
      </Button>
    ),
    [title, use, disabled],
  );
  return (
    <RecordRow actions={actions}>
      <TwoLine primary={title} secondary={description} prose />
    </RecordRow>
  );
}

/** A workflow lists its needs when chosen; the others have no dialog, so they list them here. */
function describe(
  entry: GalleryEntry,
  {
    connections,
    storedKeys,
    ready,
  }: {
    connections: TemplateContext["connections"];
    storedKeys: TemplateContext["storedKeys"];
    ready: boolean;
  },
) {
  const { description, needs } = entry.template;
  const count = `Needs ${String(needs.length)} ${needs.length === 1 ? "thing" : "things"}`;
  if (entry.kind === "workflow") return `${description} ${count}.`;
  const notes = [description, `${count}: ${needs.join("; ")}.`];
  if (entry.kind === "service") {
    const service = findService(entry.template.service);
    if (service !== undefined && !storedKeys.includes(service.keyName)) {
      notes.push(`No ${service.name} key is stored yet.`);
    }
    if (!ready) notes.push("First choose the working directory, agent and mode below.");
  } else if (missingTemplateProvider(entry.template, connections) === "github") {
    notes.push("No GitHub connection yet.");
  }
  return notes.join(" ");
}
