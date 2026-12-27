import { useCallback, useMemo, useState, type ReactNode, type SubmitEvent } from "react";

import { ChoiceList } from "../components/app/choice-list.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import {
  fillWorkflowTemplate,
  TEMPLATE_FIELDS,
  templateFields,
  type TemplateCheckout,
  type TemplateField,
  type TemplateFieldName,
  type TemplateModels,
  type TemplateValues,
  type WorkflowTemplate,
} from "./configuration/workflow-templates.js";
import { TemplateModelFields, type TemplateHost } from "./template-models.js";

const CHECKOUTS = [
  {
    value: "worktree",
    label: "A fresh worktree for each run",
    description: (
      <>
        Runs can overlap. If needed, grant permission on the daemon host with{" "}
        <code>paseo hub permissions grant workspace.manage</code>.
      </>
    ),
  },
  {
    value: "dedicated",
    label: "A dedicated checkout",
    description: (
      <>
        Use a checkout only this trigger uses. Runs go one at a time and delete uncommitted,
        untracked and ignored files. First mark it with{" "}
        <code>{'touch "$(git rev-parse --git-dir)/paseo-hub-checkout"'}</code>.
      </>
    ),
  },
] satisfies readonly { value: TemplateCheckout; label: string; description: ReactNode }[];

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
  const answers = useTemplateAnswers({ template, defaults, name, host, onFilled });
  const offersWorktree = template.worktreeYaml !== undefined;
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
      onSubmit={answers.submit}
    >
      <Needs needs={template.needs} />
      {offersWorktree ? (
        <ChoiceList
          label="Checkout for each run"
          name="checkout"
          choices={CHECKOUTS}
          {...answers.checkout}
        />
      ) : null}
      {answers.fields.map((field) => (
        <Field
          key={field}
          name={field}
          value={defaults[field]}
          error={answers.errors[field]}
          onChange={answers.watch[field]}
          fullClone={offersWorktree}
        />
      ))}
      <TemplateModelFields template={template} host={host} {...answers.where} {...answers.model} />
    </FormDialog>
  );
}

/** What the reader has answered, and the document it makes. */
function useTemplateAnswers({
  template,
  defaults,
  name,
  host,
  onFilled,
}: {
  template: WorkflowTemplate;
  defaults: TemplateValues;
  name: string;
  host: TemplateHost;
  onFilled: (yaml: string) => void;
}) {
  const [errors, setErrors] = useState<Partial<Record<TemplateFieldName, string>>>({});
  // Where the agents run decides which models there are to pick from.
  const [daemon, setDaemon] = useState(defaults.DAEMON ?? "");
  const [cwd, setCwd] = useState(defaults.CWD ?? "");
  const [models, setModels] = useState<TemplateModels>({});
  const checkout = useCheckoutChoice(template, host, daemon.trim());
  const mode = checkout.value;
  const fields = useMemo(() => templateFields(template, mode), [template, mode]);
  const submit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      // The dialog sits outside the editor's form in the page, but not in React's tree.
      event.stopPropagation();
      const data = new FormData(event.currentTarget);
      const typed = fields.map((field) => {
        const value = data.get(field);
        return [field, typeof value === "string" ? value : ""] as const;
      });
      const filled = fillWorkflowTemplate(
        template,
        { ...defaults, ...Object.fromEntries(typed) },
        { name, models, checkout: mode },
      );
      if (filled.status === "invalid") setErrors(filled.errors);
      else onFilled(filled.yaml);
    },
    [template, fields, defaults, name, models, mode, onFilled],
  );
  const watch: Partial<Record<TemplateFieldName, (value: string) => void>> = {
    DAEMON: setDaemon,
    CWD: setCwd,
  };
  return {
    errors,
    where: { daemon, cwd },
    watch,
    model: { models, onChange: setModels },
    checkout,
    fields,
    submit,
  };
}

function useCheckoutChoice(template: WorkflowTemplate, host: TemplateHost, daemon: string) {
  const [chosen, setChosen] = useState<TemplateCheckout>();
  const target = host.daemons.find(({ slug }) => slug === daemon);
  const value =
    chosen ??
    (template.worktreeYaml !== undefined && target?.canManageWorkspaces === true
      ? "worktree"
      : "dedicated");
  const onChange = useCallback(
    (next: string) => setChosen(next === "worktree" ? "worktree" : "dedicated"),
    [],
  );
  return { value, onChange };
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
  fullClone,
  onChange,
}: {
  name: TemplateFieldName;
  value: string | undefined;
  error: string | undefined;
  fullClone: boolean;
  /** Told what is typed, for a field something else in the dialog depends on. */
  onChange: ((value: string) => void) | undefined;
}) {
  const field: TemplateField = TEMPLATE_FIELDS[name];
  const initial = value ?? field.default;
  const description =
    name === "CWD" && fullClone
      ? "The path to a full Git clone on the daemon host."
      : field.description;
  return (
    <FormField
      id={`template-${name.toLowerCase()}`}
      label={field.label}
      description={description}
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
