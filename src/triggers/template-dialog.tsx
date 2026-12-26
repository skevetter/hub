import { useCallback, useState, type SubmitEvent } from "react";

import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import {
  fillWorkflowTemplate,
  TEMPLATE_FIELDS,
  templateFields,
  type TemplateField,
  type TemplateFieldName,
  type TemplateModels,
  type TemplateValues,
  type WorkflowTemplate,
} from "./configuration/workflow-templates.js";
import { TemplateModelFields, type TemplateHost } from "./template-models.js";

/** Asks for what a workflow template cannot know, after listing what it needs to work. */
export function TemplateDialog({
  template,
  defaults,
  name,
  host,
  onClose,
  onFilled,
}: {
  template: WorkflowTemplate;
  defaults: TemplateValues;
  name: string;
  host: TemplateHost;
  onClose: () => void;
  onFilled: (yaml: string) => void;
}) {
  const { errors, where, setDaemon, setCwd, models, setModels, submit } = useTemplateAnswers({
    template,
    defaults,
    name,
    onFilled,
  });
  const close = useCallback(
    (open: boolean) => {
      if (!open) onClose();
    },
    [onClose],
  );
  return (
    <FormDialog
      open
      onOpenChange={close}
      title={template.title}
      description={template.description}
      label={`Set up: ${template.title}`}
      submitLabel="Open in editor"
      busy={false}
      onSubmit={submit}
    >
      <Needs needs={template.needs} />
      {templateFields(template).map((field) => (
        <Field
          key={field}
          name={field}
          value={defaults[field]}
          error={errors[field]}
          {...(field === "DAEMON" ? { onChange: setDaemon } : {})}
          {...(field === "CWD" ? { onChange: setCwd } : {})}
        />
      ))}
      <TemplateModelFields
        template={template}
        host={host}
        {...where}
        models={models}
        onChange={setModels}
      />
    </FormDialog>
  );
}

/** What the reader has answered, and the document it makes. */
function useTemplateAnswers({
  template,
  defaults,
  name,
  onFilled,
}: {
  template: WorkflowTemplate;
  defaults: TemplateValues;
  name: string;
  onFilled: (yaml: string) => void;
}) {
  const [errors, setErrors] = useState<Partial<Record<TemplateFieldName, string>>>({});
  // Where the agents run decides which models there are to pick from.
  const [daemon, setDaemon] = useState(defaults.DAEMON ?? "");
  const [cwd, setCwd] = useState(defaults.CWD ?? "");
  const [models, setModels] = useState<TemplateModels>({});
  const submit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      // The dialog sits outside the editor's form in the page, but not in React's tree.
      event.stopPropagation();
      const data = new FormData(event.currentTarget);
      const typed = templateFields(template).map((field) => {
        const value = data.get(field);
        return [field, typeof value === "string" ? value : ""] as const;
      });
      const filled = fillWorkflowTemplate(
        template,
        { ...defaults, ...Object.fromEntries(typed) },
        name,
        models,
      );
      if (filled.status === "invalid") setErrors(filled.errors);
      else onFilled(filled.yaml);
    },
    [template, defaults, name, models, onFilled],
  );
  const where = { daemon, cwd };
  return { errors, where, setDaemon, setCwd, models, setModels, submit };
}

function Needs({ needs }: { needs: readonly string[] }) {
  return (
    <div className="grid gap-2 text-sm">
      <p id="template-needs">Before it can run, you need:</p>
      <ul
        aria-labelledby="template-needs"
        className="list-disc space-y-1 pl-5 text-muted-foreground"
      >
        {needs.map((need) => (
          <li key={need}>{need}</li>
        ))}
      </ul>
    </div>
  );
}

function Field({
  name,
  value,
  error,
  onChange,
}: {
  name: TemplateFieldName;
  value: string | undefined;
  error: string | undefined;
  /** Told what is typed, for a field something else in the dialog depends on. */
  onChange?: (value: string) => void;
}) {
  const field: TemplateField = TEMPLATE_FIELDS[name];
  const initial = value ?? field.default;
  return (
    <FormField
      id={`template-${name.toLowerCase()}`}
      label={field.label}
      description={field.description}
      kind="text"
      name={name}
      required
      {...(field.pattern === undefined ? {} : { pattern: field.pattern })}
      {...(initial === undefined ? {} : { defaultValue: initial })}
      {...(onChange === undefined ? {} : { onChange })}
      {...(error === undefined ? {} : { error })}
    />
  );
}
