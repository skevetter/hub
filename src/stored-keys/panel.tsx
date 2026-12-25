import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type SyntheticEvent } from "react";
import { ConfirmMenuItem } from "../components/app/confirm-action.js";
import { DataCell, DataRow, DataTable, type DataColumn } from "../components/app/data-table.js";
import { FailureAlert, WarningAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import { PanelSkeleton } from "../components/app/loading.js";
import { PageHeader } from "../components/app/page.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { RowActions } from "../components/app/row-actions.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import { DropdownMenuItem } from "../components/ui/dropdown-menu.js";
import { useRouteTenant } from "../projects/context.js";
import { useSnapshotQuery, type Snapshot } from "../queries/index.js";
import type { StoredKeyList, StoredKeyView } from "./dashboard.js";
import { listStoredKeys, removeStoredKey, saveStoredKey } from "./functions.js";
import { storedKeyInputSchema } from "./input.js";

const DESCRIPTION = "Keys for HTTP request steps and MCP servers, each sent only to its own hosts.";
const COLUMNS: readonly DataColumn[] = [
  { header: "Name", fill: true },
  { header: "Hosts", fill: true },
  { header: "Saved" },
  { header: "", align: "end" },
];
const EMPTY = {
  title: "No stored keys",
  description: "Add one to use it in a trigger without writing it there.",
};
const QUERY_KEY = "stored-keys";

export function StoredKeysPanel() {
  const tenant = useRouteTenant();
  const slug = tenant.organization.slug;
  const load = useServerFn(listStoredKeys);
  const snapshot = useSnapshotQuery({
    queryKey: [QUERY_KEY, tenant.organization.id],
    queryFn: () => load({ data: { organizationSlug: slug } }),
  });
  const reload = snapshot.refetch;
  const retry = useCallback(() => {
    reload();
  }, [reload]);
  return <StoredKeysBody key={slug} snapshot={snapshot} slug={slug} onRetry={retry} />;
}

function StoredKeysBody({
  snapshot,
  slug,
  onRetry,
}: {
  snapshot: Snapshot<StoredKeyList>;
  slug: string;
  onRetry: () => void;
}) {
  const header = <PageHeader title="Stored keys" description={DESCRIPTION} />;
  if (snapshot.status === "pending") {
    return (
      <>
        {header}
        <PanelSkeleton />
      </>
    );
  }
  if (snapshot.status === "error") {
    return (
      <>
        {header}
        <FailureAlert
          title="Stored keys not loaded"
          error={snapshot.error}
          fallback="Hub couldn't load the stored keys."
          onRetry={onRetry}
        />
      </>
    );
  }
  return <StoredKeyList slug={slug} list={snapshot.data} />;
}

/** The key being added or replaced. A replacement keeps the name and asks for the value again. */
interface Editing {
  name: string;
  hosts: string;
}

function StoredKeyList({ slug, list }: { slug: string; list: StoredKeyList }) {
  const [editing, setEditing] = useState<Editing>();
  const add = useCallback(() => setEditing({ name: "", hosts: "" }), []);
  const close = useCallback((open: boolean) => {
    if (!open) setEditing(undefined);
  }, []);
  const done = useCallback(() => setEditing(undefined), []);
  const remove = useRemoveKey(slug);
  return (
    <>
      <PageHeader title="Stored keys" description={DESCRIPTION}>
        <Button type="button" onClick={add} disabled={!list.available}>
          Add key
        </Button>
      </PageHeader>
      <Section>
        {list.available ? null : (
          <WarningAlert title="Stored keys are off">
            Set PASEO_HUB_SECRETS_KEY to 32 or more random characters and restart Hub.
          </WarningAlert>
        )}
        {remove.failed ? (
          <FailureAlert
            title="Key not deleted"
            error={remove.error}
            fallback="Hub couldn't delete the key."
          />
        ) : null}
        <DataTable
          label="Stored keys"
          columns={COLUMNS}
          isEmpty={list.keys.length === 0}
          empty={EMPTY}
        >
          {list.keys.map((key) => (
            <StoredKeyRow
              key={key.name}
              record={key}
              canReplace={list.available}
              onReplace={setEditing}
              onDelete={remove.run}
            />
          ))}
        </DataTable>
      </Section>
      {editing === undefined ? null : (
        <StoredKeyDialog slug={slug} editing={editing} onOpenChange={close} onSaved={done} />
      )}
    </>
  );
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return useCallback(() => queryClient.invalidateQueries({ queryKey: [QUERY_KEY] }), [queryClient]);
}

function useRemoveKey(slug: string) {
  const command = useServerFn(removeStoredKey);
  const invalidate = useInvalidate();
  const remove = useMutation({
    mutationFn: command,
    onSuccess: async (result) => {
      if (result.status === "ok") toast({ id: "stored-key-deleted", title: "Key deleted" });
      await invalidate();
    },
  });
  const { mutate } = remove;
  const run = useCallback(
    (name: string) => mutate({ data: { organizationSlug: slug, name } }),
    [mutate, slug],
  );
  return {
    run,
    failed: remove.isError || remove.data?.status === "error",
    error: remove.data,
  };
}

function StoredKeyRow({
  record,
  canReplace,
  onReplace,
  onDelete,
}: {
  record: StoredKeyView;
  canReplace: boolean;
  onReplace: (editing: Editing) => void;
  onDelete: (name: string) => void;
}) {
  const replace = useCallback(
    () => onReplace({ name: record.name, hosts: record.hosts.join(", ") }),
    [onReplace, record],
  );
  const confirm = useCallback(() => onDelete(record.name), [onDelete, record.name]);
  return (
    <DataRow>
      <DataCell>{record.name}</DataCell>
      <DataCell muted>{record.hosts.join(", ")}</DataCell>
      <DataCell muted>
        <RelativeTime value={record.updatedAt} />
      </DataCell>
      <DataCell>
        <RowActions label={`Actions for ${record.name}`}>
          {canReplace ? <DropdownMenuItem onSelect={replace}>Replace</DropdownMenuItem> : null}
          <ConfirmMenuItem
            label="Delete"
            title={`Delete ${record.name}?`}
            description="Triggers that use it will fail until a key with this name is saved again."
            confirmLabel="Delete key"
            cancelLabel="Keep key"
            onConfirm={confirm}
            destructive
          />
        </RowActions>
      </DataCell>
    </DataRow>
  );
}

function textOf(form: FormData, field: string): string {
  const value = form.get(field);
  return typeof value === "string" ? value : "";
}

function useSaveKey(slug: string, onSaved: () => void) {
  const command = useServerFn(saveStoredKey);
  const invalidate = useInvalidate();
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
    (event: SyntheticEvent<HTMLFormElement>, name: string) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const parsed = storedKeyInputSchema.safeParse({
        name: name === "" ? form.get("name") : name,
        hosts: textOf(form, "hosts")
          .split(/[\s,]+/u)
          .filter((host) => host !== ""),
        value: form.get("value"),
      });
      setInvalid(parsed.success ? undefined : parsed.error.issues[0]?.message);
      if (parsed.success) mutate({ data: { organizationSlug: slug, key: parsed.data } });
    },
    [mutate, slug],
  );
  const failed = save.isError || save.data?.status === "error";
  return { submit, busy: save.isPending, failure: failed ? save.data : invalid };
}

function StoredKeyDialog({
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
  const { submit, busy, failure } = useSaveKey(slug, onSaved);
  const replacing = editing.name !== "";
  const onSubmit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => submit(event, editing.name),
    [submit, editing.name],
  );
  return (
    <FormDialog
      open
      onOpenChange={onOpenChange}
      title={replacing ? `Replace ${editing.name}` : "Add key"}
      description="Hub encrypts the value and never shows it again."
      label={replacing ? "Replace key" : "Add key"}
      submitLabel="Save key"
      busy={busy}
      onSubmit={onSubmit}
    >
      {failure === undefined ? null : (
        <FailureAlert
          title="Key not saved"
          error={failure}
          fallback="Hub couldn't save the key."
          focusOnArrival
        />
      )}
      {replacing ? null : (
        <FormField
          id="stored-key-name"
          label="Name"
          kind="text"
          name="name"
          description="Used as ${{ paseo.keys.<name> }}."
          required
        />
      )}
      <FormField
        id="stored-key-hosts"
        label="Hosts"
        kind="text"
        name="hosts"
        defaultValue={editing.hosts}
        description="Where it may be sent, such as api.example.com. Separate several with commas."
        required
      />
      <FormField id="stored-key-value" label="Value" kind="secret" name="value" required />
    </FormDialog>
  );
}
