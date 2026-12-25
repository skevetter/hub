import { useCallback, useMemo, useState } from "react";

import { Card } from "../components/app/card.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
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

/** Enough to choose from without pushing the form off the screen. */
const SHOWN_FIRST = 4;

/** Ready-made starting points for a new trigger. Picking one fills the editor. */
export function TemplateGallery({
  form,
  connections,
  storedKeys,
  onChange,
  onYaml,
}: {
  form: TriggerFormValue;
  connections: TemplateContext["connections"];
  storedKeys: TemplateContext["storedKeys"];
  onChange: (form: TriggerFormValue) => void;
  onYaml: (yaml: string) => void;
}) {
  const [asking, setAsking] = useState<WorkflowTemplate>();
  const context = useTemplateContext(connections, storedKeys);
  const [all, setAll] = useState(false);
  const toggleAll = useCallback(() => setAll((shown) => !shown), []);
  const use = useCallback(
    (entry: GalleryEntry) => {
      if (entry.kind === "workflow") setAsking(entry.template);
      else if (entry.kind === "service") {
        onYaml(serviceTemplateYaml(form, entry.template, context()));
      } else onChange(applyTriggerTemplate(form, entry.template, context()));
    },
    [form, context, onChange, onYaml],
  );
  const close = useCallback(() => setAsking(undefined), []);
  const ready = serviceTemplateReady(form);
  return (
    <Card
      title="Start from a template"
      description="A template is a starting point. Read what it wrote before you save."
    >
      <RecordList label="Trigger templates">
        {TEMPLATE_GALLERY.slice(0, all ? undefined : SHOWN_FIRST).map((entry) => (
          <TemplateRow
            key={entry.template.id}
            entry={entry}
            description={describe(entry, { connections, storedKeys, ready })}
            disabled={entry.kind === "service" && !ready}
            onUse={use}
          />
        ))}
      </RecordList>
      <Button type="button" variant="outline" size="sm" onClick={toggleAll} aria-expanded={all}>
        {all ? "Show fewer templates" : `Show all ${String(TEMPLATE_GALLERY.length)} templates`}
      </Button>
      {asking === undefined ? null : (
        <TemplateDialog
          template={asking}
          defaults={templateDefaults(form, context())}
          name={templateName(form.name, asking.id)}
          onClose={close}
          onFilled={onYaml}
        />
      )}
    </Card>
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
