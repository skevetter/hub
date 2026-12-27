import { useCallback, useEffect, useMemo, useState } from "react";

import { Combobox, type ComboboxOption } from "../components/app/combobox.js";
import { FormField } from "../components/app/form-field.js";
import {
  templateAgents,
  type TemplateModels,
  type WorkflowTemplate,
} from "./configuration/workflow-templates.js";
import { useDaemonProviderCatalog } from "./use-daemon-provider-catalog.js";

/** Whose daemons the dialog can ask for their models. */
export interface TemplateHost {
  organizationSlug: string;
  daemons: readonly { id: string; slug: string; canManageWorkspaces: boolean }[];
}

const DEFAULT_MODEL: ComboboxOption = { value: "", label: "Daemon's default" };

/** Long enough that a path being typed does not ask the daemon once a letter. */
const SETTLE_MS = 600;

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

/**
 * A model for each agent the template starts. Shown once the daemon and directory typed above
 * name a daemon which says what it offers; until then every agent keeps the default.
 */
export function TemplateModelFields({
  template,
  host,
  daemon,
  cwd,
  models,
  onChange,
}: {
  template: WorkflowTemplate;
  host: TemplateHost;
  daemon: string;
  cwd: string;
  models: TemplateModels;
  onChange: (models: TemplateModels) => void;
}) {
  const agents = useMemo(() => templateAgents(template), [template]);
  const daemonId = host.daemons.find((candidate) => candidate.slug === daemon)?.id;
  const { entries } = useDaemonProviderCatalog(host.organizationSlug, daemonId, useSettled(cwd));
  const offered = useMemo(
    () =>
      (entries?.find((entry) => entry.provider === "claude")?.models ?? [])
        .filter((model) => model.isSelectable !== false)
        .map((model) => ({ value: model.id, label: model.label, detail: model.id })),
    [entries],
  );
  if (offered.length === 0) return null;
  return agents.map(({ step }) => (
    <ModelField
      key={step}
      step={step}
      label={agents.length === 1 ? "Model" : `Model for the ${step} step`}
      offered={offered}
      models={models}
      onChange={onChange}
    />
  ));
}

function ModelField({
  step,
  label,
  offered,
  models,
  onChange,
}: {
  step: string;
  label: string;
  offered: readonly ComboboxOption[];
  models: TemplateModels;
  onChange: (models: TemplateModels) => void;
}) {
  const options = useMemo(() => [DEFAULT_MODEL, ...offered], [offered]);
  const choose = useCallback(
    ({ value }: ComboboxOption) => {
      const { [step]: _replaced, ...others } = models;
      onChange(value === "" ? others : { ...others, [step]: value });
    },
    [step, models, onChange],
  );
  return (
    <FormField
      id={`template-model-${step}`}
      label={label}
      description="A smaller model costs less and suits short work."
    >
      {(control) => (
        <Combobox
          {...control}
          value={models[step] ?? ""}
          options={options}
          placeholder="Daemon's default"
          searchPlaceholder="Search models…"
          empty="No models found."
          onChange={choose}
        />
      )}
    </FormField>
  );
}
