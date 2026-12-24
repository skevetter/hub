import { useCallback, useMemo } from "react";

import { Card } from "../components/app/card.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
import { TwoLine } from "../components/app/two-line.js";
import { Button } from "../components/ui/button.js";
import type { TriggerFormValue } from "./configuration/editor.js";
import {
  applyTriggerTemplate,
  missingTemplateProvider,
  TRIGGER_TEMPLATES,
  type TemplateContext,
  type TriggerTemplate,
} from "./configuration/templates.js";

/** Ready-made starting points for a new trigger. Picking one fills the form below. */
export function TemplateGallery({
  form,
  connections,
  onChange,
}: {
  form: TriggerFormValue;
  connections: TemplateContext["connections"];
  onChange: (form: TriggerFormValue) => void;
}) {
  const use = useCallback(
    (template: TriggerTemplate) =>
      onChange(
        applyTriggerTemplate(form, template, {
          connections,
          timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      ),
    [form, connections, onChange],
  );
  return (
    <Card
      title="Start from a template"
      description="A template fills in the event, name and instructions. You choose where it runs."
    >
      <RecordList label="Trigger templates">
        {TRIGGER_TEMPLATES.map((template) => (
          <TemplateRow
            key={template.id}
            template={template}
            description={describe(template, connections)}
            onUse={use}
          />
        ))}
      </RecordList>
    </Card>
  );
}

function TemplateRow({
  template,
  description,
  onUse,
}: {
  template: TriggerTemplate;
  description: string;
  onUse: (template: TriggerTemplate) => void;
}) {
  const use = useCallback(() => onUse(template), [onUse, template]);
  const actions = useMemo(
    () => (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Use template: ${template.title}`}
        onClick={use}
      >
        Use
      </Button>
    ),
    [template.title, use],
  );
  return (
    <RecordRow actions={actions}>
      <TwoLine primary={template.title} secondary={description} prose />
    </RecordRow>
  );
}

function describe(template: TriggerTemplate, connections: TemplateContext["connections"]) {
  return missingTemplateProvider(template, connections) === "github"
    ? `${template.description} Needs a GitHub connection.`
    : template.description;
}
