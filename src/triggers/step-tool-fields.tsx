import { useCallback, useMemo, type ComponentProps } from "react";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { Combobox } from "../components/app/combobox.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FormField, type FieldControl } from "../components/app/form-field.js";
import {
  integrationActions,
  integrationProviders,
  type IntegrationAction,
  type IntegrationProvider,
} from "../integration-tools/grants.js";
import { sharedYamlField } from "./configuration/editor.js";
import {
  EMPTY_TOOL_GRANT,
  type ToolErrorField,
  type ToolGrantFormValue,
} from "./configuration/editor-tools.js";
import type { TriggerSnapshot } from "./functions.js";
import {
  fieldError,
  patchStepAt,
  stepAt,
  stepFieldId,
  stepFieldKey,
  useFlaggedOpen,
  type StepFieldProps,
} from "./step-form-model.js";

const PROVIDER_NAMES: Record<IntegrationProvider, string> = { slack: "Slack", discord: "Discord" };

const CHANNEL_DESCRIPTIONS: Record<IntegrationProvider, string> = {
  slack: "Comma-separated channel IDs.",
  discord: "Comma-separated text or forum channel IDs. Threads follow their parent.",
};

const ACTION_LABELS: Record<IntegrationAction, string> = {
  read: "Read messages",
  post: "Post messages",
};

type StepToolProps = StepFieldProps & { connections: TriggerSnapshot["connections"] };

export function StepToolFields(props: StepToolProps) {
  const { form, errors, index } = props;
  const prefix = `${stepFieldKey(index, "tools")}.`;
  const [open, setOpen] = useFlaggedOpen(
    Object.keys(errors).some((key) => key.startsWith(prefix)),
    Object.keys(stepAt(form, index).tools).length > 0,
  );
  return (
    <Disclosure
      id={stepFieldId("trigger-tools", index)}
      open={open}
      onOpenChange={setOpen}
      title="Slack and Discord access"
      description="Let the agent read or post in only the channels you name."
    >
      <div className="grid items-start gap-6 sm:grid-cols-2">
        {integrationProviders.map((provider) => (
          <ProviderToolFields key={provider} {...props} provider={provider} />
        ))}
      </div>
    </Disclosure>
  );
}

type GrantUpdate = (patch: Partial<ToolGrantFormValue>) => void;

function ProviderToolFields(props: StepToolProps & { provider: IntegrationProvider }) {
  const { form, onChange, index, connections, provider } = props;
  const tools = stepAt(form, index).tools;
  const grant = tools[provider] ?? EMPTY_TOOL_GRANT;
  const update = useCallback<GrantUpdate>(
    (patch) =>
      onChange(
        patchStepAt(form, index, { tools: { ...tools, [provider]: { ...grant, ...patch } } }),
      ),
    [form, onChange, index, tools, provider, grant],
  );
  return (
    <div className="grid content-start gap-4">
      <ConnectionField
        {...props}
        connections={connections}
        value={grant.connection}
        update={update}
      />
      {grant.connection === "" ? null : (
        <ProviderGrantScope {...props} grant={grant} update={update} />
      )}
    </div>
  );
}

type ComboboxProps = ComponentProps<typeof Combobox>;
function ConnectionField(
  props: StepToolProps & { provider: IntegrationProvider; value: string; update: GrantUpdate },
) {
  const { form, index, connections, provider, value, update } = props;
  const name = PROVIDER_NAMES[provider];
  const options = useMemo(
    () => [
      { value: "", label: `No ${name} access` },
      ...connections
        .filter((connection) => connection.provider === provider)
        .map((connection) => ({ value: connection.slug, label: connection.label })),
    ],
    [connections, provider, name],
  );
  const select = useCallback<ComboboxProps["onChange"]>(
    (option) => update({ connection: option.value }),
    [update],
  );
  const render = useCallback(
    (control: FieldControl) => (
      <Combobox
        {...control}
        value={value}
        options={options}
        placeholder={`Select a ${name} connection`}
        empty={`No ${name} connections found.`}
        onChange={select}
      />
    ),
    [value, options, name, select],
  );
  return (
    <FormField
      id={stepFieldId(`trigger-tools-${provider}`, index)}
      label={`${name} connection`}
      {...sharedYamlField(form, stepFieldKey(index, "tools"))}
      {...toolError(props, `tools.${provider}.connection`)}
    >
      {render}
    </FormField>
  );
}

function ProviderGrantScope(
  props: StepToolProps & {
    provider: IntegrationProvider;
    grant: ToolGrantFormValue;
    update: GrantUpdate;
  },
) {
  const { form, index, provider, grant, update } = props;
  const id = stepFieldId(`trigger-tools-${provider}`, index);
  const shared = sharedYamlField(form, stepFieldKey(index, "tools"));
  const actionsError = props.errors[stepFieldKey(index, `tools.${provider}.actions`)];
  const setChannels = useCallback((channels: string) => update({ channels }), [update]);
  const toggle = useCallback(
    (action: IntegrationAction, checked: boolean) =>
      update({
        actions: checked
          ? [...grant.actions, action]
          : grant.actions.filter((candidate) => candidate !== action),
      }),
    [grant.actions, update],
  );
  return (
    <>
      <FormField
        id={`${id}-channels`}
        label={`${PROVIDER_NAMES[provider]} channel IDs`}
        description={CHANNEL_DESCRIPTIONS[provider]}
        kind="text"
        name={`${id}-channels`}
        value={grant.channels}
        onChange={setChannels}
        required
        {...shared}
        {...toolError(props, `tools.${provider}.channels`)}
      />
      <div role="group" aria-label={`${PROVIDER_NAMES[provider]} actions`} className="grid gap-2">
        {integrationActions.map((action) => (
          <ActionCheckbox
            key={action}
            id={`${id}-${action}`}
            action={action}
            checked={grant.actions.includes(action)}
            disabled={shared.disabled === true}
            onToggle={toggle}
          />
        ))}
        {actionsError === undefined ? null : (
          <p role="alert" className="text-sm text-destructive">
            {actionsError}
          </p>
        )}
      </div>
    </>
  );
}

function ActionCheckbox({
  id,
  action,
  checked,
  disabled,
  onToggle,
}: {
  id: string;
  action: IntegrationAction;
  checked: boolean;
  disabled: boolean;
  onToggle: (action: IntegrationAction, checked: boolean) => void;
}) {
  const change = useCallback((next: boolean) => onToggle(action, next), [action, onToggle]);
  return (
    <CheckboxField
      id={id}
      label={ACTION_LABELS[action]}
      checked={checked}
      disabled={disabled}
      onChange={change}
    />
  );
}

function toolError({ errors, index }: StepFieldProps, field: ToolErrorField) {
  return fieldError(errors, stepFieldKey(index, field));
}
