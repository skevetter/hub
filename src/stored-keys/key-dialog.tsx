import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type SyntheticEvent } from "react";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import { toast } from "../components/app/toast-store.js";
import type { ServiceDefinition } from "../services/catalog.js";
import { saveStoredKey } from "./functions.js";
import { storedKeyInputSchema } from "./input.js";

export const STORED_KEYS_QUERY_KEY = "stored-keys";

/** The key being added or replaced. A replacement keeps the name and asks for the value again. */
export interface Editing {
  name: string;
  hosts: string;
  /** Set for a new key of a catalog service, which fills the form in. */
  service?: ServiceDefinition;
}

export function useInvalidateStoredKeys() {
  const queryClient = useQueryClient();
  return useCallback(
    () => queryClient.invalidateQueries({ queryKey: [STORED_KEYS_QUERY_KEY] }),
    [queryClient],
  );
}

function textOf(form: FormData, field: string): string {
  const value = form.get(field);
  return typeof value === "string" ? value : "";
}

/** What the form holds, as a stored key. A service may build the value from several fields. */
export function storedKeyFromForm(form: FormData, editing: Editing) {
  const { service } = editing;
  const hosts = `${textOf(form, "hosts")} ${textOf(form, "ownHost")}`
    .split(/[\s,]+/u)
    .filter((host) => host !== "");
  const value =
    service?.credential === undefined
      ? textOf(form, "value")
      : service.credential.compose(
          Object.fromEntries(
            service.credential.fields.map(({ id }) => [id, textOf(form, `field-${id}`).trim()]),
          ),
        );
  const replacing = service === undefined && editing.name !== "";
  return { name: replacing ? editing.name : textOf(form, "name"), hosts, value };
}

function useSaveKey(slug: string, editing: Editing, onSaved: () => void) {
  const command = useServerFn(saveStoredKey);
  const invalidate = useInvalidateStoredKeys();
  const [invalid, setInvalid] = useState<string>();
  const save = useMutation({
    mutationFn: command,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await invalidate();
      toast({ id: "stored-key-saved", title: "Key saved" });
      onSaved();
    },
  });
  const { mutate } = save;
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const parsed = storedKeyInputSchema.safeParse(
        storedKeyFromForm(new FormData(event.currentTarget), editing),
      );
      setInvalid(parsed.success ? undefined : parsed.error.issues[0]?.message);
      if (parsed.success) mutate({ data: { organizationSlug: slug, key: parsed.data } });
    },
    [mutate, slug, editing],
  );
  const failed = save.isError || save.data?.status === "error";
  return { submit, busy: save.isPending, failure: failed ? save.data : invalid };
}

export function StoredKeyDialog({
  slug,
  editing,
  onOpenChange,
  onSaved,
}: {
  slug: string;
  editing: Editing;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const { submit, busy, failure } = useSaveKey(slug, editing, onSaved);
  const { service } = editing;
  const replacing = service === undefined && editing.name !== "";
  const title = dialogTitle(editing, replacing);
  return (
    <FormDialog
      open
      onOpenChange={onOpenChange}
      title={title}
      description="Hub encrypts the value and never shows it again."
      label={title}
      submitLabel="Save key"
      busy={busy}
      onSubmit={submit}
    >
      {failure === undefined ? null : (
        <FailureAlert
          title="Key not saved"
          error={failure}
          fallback="Hub couldn't save the key."
          focusOnArrival
        />
      )}
      {service === undefined ? null : <ServiceHelp service={service} />}
      {replacing ? null : (
        <FormField
          id="stored-key-name"
          label="Name"
          kind="text"
          name="name"
          defaultValue={editing.name}
          description="Used as ${{ paseo.keys.<name> }}."
          required
        />
      )}
      <HostFields service={service} hosts={editing.hosts} />
      <ValueFields service={service} />
    </FormDialog>
  );
}

function HostFields({ service, hosts }: { service: ServiceDefinition | undefined; hosts: string }) {
  const own = service?.ownHost;
  return (
    <>
      {own === undefined ? null : (
        <FormField
          id="stored-key-own-host"
          label={own.label}
          kind="text"
          name="ownHost"
          placeholder={`your-site${own.suffix}`}
          required
        />
      )}
      <FormField
        id="stored-key-hosts"
        label={own === undefined ? "Hosts" : "Other hosts"}
        kind="text"
        name="hosts"
        defaultValue={hosts}
        description="Where it may be sent, such as api.example.com. Separate several with commas."
        required={own === undefined}
      />
    </>
  );
}

function dialogTitle({ name, service }: Editing, replacing: boolean): string {
  if (service !== undefined) return `Add ${service.name} key`;
  return replacing ? `Replace ${name}` : "Add key";
}

function ServiceHelp({ service }: { service: ServiceDefinition }) {
  return (
    <p className="text-sm text-muted-foreground">
      {service.keyHelp}{" "}
      <a className="text-link underline" href={service.keyHelpUrl} target="_blank" rel="noreferrer">
        {service.name} documentation
      </a>
    </p>
  );
}

function ValueFields({ service }: { service: ServiceDefinition | undefined }) {
  if (service?.credential === undefined) {
    return <FormField id="stored-key-value" label="Value" kind="secret" name="value" required />;
  }
  return service.credential.fields.map((field) => (
    <FormField
      key={field.id}
      id={`stored-key-field-${field.id}`}
      label={field.label}
      kind={field.secret ? "secret" : "text"}
      name={`field-${field.id}`}
      required
    />
  ));
}
