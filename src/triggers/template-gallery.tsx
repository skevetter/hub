import { useCallback, useMemo } from "react";

import { Card } from "../components/app/card.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
import { TwoLine } from "../components/app/two-line.js";
import { Button } from "../components/ui/button.js";
import { findService } from "../services/catalog.js";
import type { TriggerFormValue } from "./configuration/editor.js";
import {
  applyTriggerTemplate,
  applyWorkflowTemplate,
  missingTemplateProvider,
  SERVICE_TEMPLATES,
  serviceTemplateReady,
  serviceTemplateYaml,
  type ServiceTemplate,
  TRIGGER_TEMPLATES,
  WORKFLOW_TEMPLATES,
  type TemplateContext,
  type TriggerTemplate,
} from "./configuration/templates.js";

interface GalleryProps {
  form: TriggerFormValue;
  connections: TemplateContext["connections"];
  storedKeys: TemplateContext["storedKeys"];
  onChange: (form: TriggerFormValue) => void;
  onYaml: (yaml: string) => void;
}

/** Ready-made starting points for a new trigger. Picking one fills the form below. */
export function TemplateGallery({ form, connections, storedKeys, onChange, onYaml }: GalleryProps) {
  const { use, useWorkflow, useService } = useTemplateActions({
    form,
    connections,
    storedKeys,
    onChange,
    onYaml,
  });
  // The later steps copy the agent, so it has to be chosen first.
  const ready = serviceTemplateReady(form);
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
        {WORKFLOW_TEMPLATES.map((template) => (
          <TemplateRow
            key={template.id}
            template={template}
            description={
              ready
                ? template.description
                : `${template.description} First choose the working directory, agent and mode below.`
            }
            disabled={!ready}
            onUse={useWorkflow}
          />
        ))}
        {SERVICE_TEMPLATES.map((template) => (
          <TemplateRow
            key={template.id}
            template={template}
            description={describeService(template, storedKeys, ready)}
            disabled={!ready}
            onUse={useService}
          />
        ))}
      </RecordList>
    </Card>
  );
}

/** What choosing a template of each kind does to the form. */
function useTemplateActions({ form, connections, storedKeys, onChange, onYaml }: GalleryProps) {
  const context = useCallback(
    () => ({
      connections,
      storedKeys,
      timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    [connections, storedKeys],
  );
  const use = useCallback(
    (template: TriggerTemplate) => onChange(applyTriggerTemplate(form, template, context())),
    [form, context, onChange],
  );
  const useService = useCallback(
    (template: TriggerTemplate) => {
      const found = SERVICE_TEMPLATES.find(({ id }) => id === template.id);
      if (found !== undefined) onYaml(serviceTemplateYaml(form, found, context()));
    },
    [form, context, onYaml],
  );
  const useWorkflow = useCallback(
    (template: TriggerTemplate) => {
      const found = WORKFLOW_TEMPLATES.find(({ id }) => id === template.id);
      if (found !== undefined) onChange(applyWorkflowTemplate(form, found, context()));
    },
    [form, context, onChange],
  );
  return { use, useWorkflow, useService };
}

function TemplateRow({
  template,
  description,
  disabled = false,
  onUse,
}: {
  template: TriggerTemplate;
  description: string;
  disabled?: boolean;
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
        disabled={disabled}
      >
        Use
      </Button>
    ),
    [template.title, use, disabled],
  );
  return (
    <RecordRow actions={actions}>
      <TwoLine primary={template.title} secondary={description} prose />
    </RecordRow>
  );
}

function describeService(
  template: ServiceTemplate,
  storedKeys: TemplateContext["storedKeys"],
  ready: boolean,
) {
  const service = findService(template.service);
  const notes = [template.description];
  if (service !== undefined && !storedKeys.includes(service.keyName)) {
    notes.push(`Needs a ${service.name} key.`);
  }
  if (!ready) notes.push("First choose the working directory, agent and mode below.");
  return notes.join(" ");
}

function describe(template: TriggerTemplate, connections: TemplateContext["connections"]) {
  return missingTemplateProvider(template, connections) === "github"
    ? `${template.description} Needs a GitHub connection.`
    : template.description;
}
