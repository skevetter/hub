import { useCallback, useMemo, useState, type SyntheticEvent } from "react";
import { Combobox, type ComboboxOption } from "../components/app/combobox.js";
import { FailureAlert, NoticeAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField, type FieldControl } from "../components/app/form-field.js";
import { Button } from "../components/ui/button.js";
import { SERVICES } from "../services/catalog.js";
import { agentPlaces, insertServiceAction, insertServiceServer } from "../services/insert.js";

interface SavedKey {
  name: string;
  hosts: readonly string[];
}

interface Choice extends ComboboxOption {
  insert: (yaml: string) => string;
  server: boolean;
}

/** Everything the catalog can add to this document: services with a saved key come first. */
export function serviceChoices(yaml: string, storedKeys: readonly SavedKey[]): Choice[] {
  const places = agentPlaces(yaml);
  const keyed = SERVICES.map(
    (service) => [service, storedKeys.find(({ name }) => name === service.keyName)] as const,
  );
  const ordered = [
    ...keyed.filter(([, key]) => key !== undefined),
    ...keyed.filter(([, key]) => key === undefined),
  ];
  return ordered.flatMap(([service, key]) => {
    const detail = key === undefined ? "Needs a key" : "Key saved";
    const actions: Choice[] = service.actions.map((action) => ({
      value: `${service.id}/${action.id}`,
      label: `${service.name}: ${action.title}`,
      detail,
      server: false,
      insert: (source) =>
        insertServiceAction(source, service, action.id, { hosts: key?.hosts ?? [] }),
    }));
    if (service.mcp === undefined) return actions;
    const servers: Choice[] = places.map((place) => ({
      value: `${service.id}/mcp/${place.path.join(".")}`,
      label: `${service.name}: Add MCP server to ${place.label}`,
      detail,
      server: true,
      insert: (source) => insertServiceServer(source, service, place),
    }));
    return actions.concat(servers);
  });
}

/** Adds a catalog request step or MCP server to the trigger, which is then edited as YAML. */
export function ServicePicker({
  yaml,
  storedKeys,
  onInsert,
}: {
  yaml: string | undefined;
  storedKeys: readonly SavedKey[];
  onInsert: (yaml: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  return (
    <div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={show}
        disabled={yaml === undefined}
      >
        Add from a service
      </Button>
      {open && yaml !== undefined ? (
        <ServiceDialog
          yaml={yaml}
          storedKeys={storedKeys}
          onOpenChange={setOpen}
          onInsert={onInsert}
        />
      ) : null}
    </div>
  );
}

function useChosenAddition(
  yaml: string,
  choices: readonly Choice[],
  onAdded: (yaml: string) => void,
) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();
  const choice = choices.find((entry) => entry.value === value);
  const select = useCallback((option: Choice) => setValue(option.value), []);
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (choice === undefined) {
        setError("Choose what to add.");
        return;
      }
      try {
        onAdded(choice.insert(yaml));
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Hub couldn't add it.");
      }
    },
    [choice, yaml, onAdded],
  );
  return { value, choice, error, select, submit };
}

function ServiceDialog({
  yaml,
  storedKeys,
  onOpenChange,
  onInsert,
}: {
  yaml: string;
  storedKeys: readonly SavedKey[];
  onOpenChange: (open: boolean) => void;
  onInsert: (yaml: string) => void;
}) {
  const choices = useMemo(() => serviceChoices(yaml, storedKeys), [yaml, storedKeys]);
  const added = useCallback(
    (next: string) => {
      onInsert(next);
      onOpenChange(false);
    },
    [onInsert, onOpenChange],
  );
  const { value, choice, error, select, submit } = useChosenAddition(yaml, choices, added);
  const control = useCallback(
    (field: FieldControl) => (
      <Combobox
        {...field}
        value={value}
        options={choices}
        onChange={select}
        placeholder="Select an action"
        searchPlaceholder="Search services…"
        empty="Nothing matches."
      />
    ),
    [value, choices, select],
  );
  return (
    <FormDialog
      open
      onOpenChange={onOpenChange}
      title="Add from a service"
      description="Hub writes it into the YAML. Replace the words in capitals before saving."
      label="Add from a service"
      submitLabel="Add to trigger"
      busy={false}
      onSubmit={submit}
    >
      {error === undefined ? null : (
        <FailureAlert title="Not added" error={error} fallback={error} />
      )}
      <FormField id="service-choice" label="Action">
        {control}
      </FormField>
      {choice?.server === true ? (
        <NoticeAlert tone="neutral" title="The daemon receives the key">
          An MCP server is started by the daemon, so the daemon machine receives the key and Paseo
          keeps it in the agent&apos;s configuration there.
        </NoticeAlert>
      ) : null}
    </FormDialog>
  );
}
