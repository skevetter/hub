import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState } from "react";
import { ConfirmMenuItem } from "../components/app/confirm-action.js";
import { DataCell, DataRow, DataTable, type DataColumn } from "../components/app/data-table.js";
import { FailureAlert, NoticeAlert, WarningAlert } from "../components/app/failure-alert.js";
import { PanelSkeleton } from "../components/app/loading.js";
import { PageHeader } from "../components/app/page.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { RowActions } from "../components/app/row-actions.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { useRouteTenant } from "../projects/context.js";
import { SERVICES, serviceForKey, type ServiceDefinition } from "../services/catalog.js";
import type { KeyTestResult } from "../services/test-key.js";
import { useSnapshotQuery, type Snapshot } from "../queries/index.js";
import type { StoredKeyList, StoredKeyView } from "./dashboard.js";
import { listStoredKeys, removeStoredKey, testStoredKey } from "./functions.js";
import {
  STORED_KEYS_QUERY_KEY,
  StoredKeyDialog,
  useInvalidateStoredKeys,
  type Editing,
} from "./key-dialog.js";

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

export function StoredKeysPanel() {
  const tenant = useRouteTenant();
  const slug = tenant.organization.slug;
  const load = useServerFn(listStoredKeys);
  const snapshot = useSnapshotQuery({
    queryKey: [STORED_KEYS_QUERY_KEY, tenant.organization.id],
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

function StoredKeyList({ slug, list }: { slug: string; list: StoredKeyList }) {
  const [editing, setEditing] = useState<Editing>();
  const add = useCallback(() => setEditing({ name: "", hosts: "" }), []);
  const close = useCallback((open: boolean) => {
    if (!open) setEditing(undefined);
  }, []);
  const done = useCallback(() => setEditing(undefined), []);
  const remove = useRemoveKey(slug);
  const test = useTestKey(slug);
  return (
    <>
      <PageHeader title="Stored keys" description={DESCRIPTION}>
        {list.available ? <ServiceKeyMenu onSelect={setEditing} /> : null}
        <Button type="button" onClick={add} disabled={!list.available}>
          Add key
        </Button>
      </PageHeader>
      <Section>
        {list.available ? null : (
          <WarningAlert title="Stored keys are off">
            Set PASEO_HUB_SECRETS_KEY to 32 or more random characters and restart Hub. Services you
            can then add: {SERVICES.map((service) => service.name).join(", ")}.
          </WarningAlert>
        )}
        {remove.failed ? (
          <FailureAlert
            title="Key not deleted"
            error={remove.error}
            fallback="Hub couldn't delete the key."
          />
        ) : null}
        <KeyTestReport test={test} />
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
              onTest={test.run}
              testing={test.pending}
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

function useRemoveKey(slug: string) {
  const command = useServerFn(removeStoredKey);
  const invalidate = useInvalidateStoredKeys();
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
  onTest,
  testing,
}: {
  record: StoredKeyView;
  canReplace: boolean;
  onReplace: (editing: Editing) => void;
  onDelete: (name: string) => void;
  onTest: (target: { serviceId: string; name: string }) => void;
  testing: boolean;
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
        {canReplace ? <TestButton record={record} onTest={onTest} testing={testing} /> : null}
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

/** Shown for a key which matches a catalog service with a check. */
function TestButton({
  record,
  onTest,
  testing,
}: {
  record: StoredKeyView;
  onTest: (target: { serviceId: string; name: string }) => void;
  testing: boolean;
}) {
  const serviceId = serviceForKey(record)?.id;
  const check = useCallback(() => {
    if (serviceId !== undefined) onTest({ serviceId, name: record.name });
  }, [onTest, serviceId, record.name]);
  if (serviceId === undefined) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={check}
      disabled={testing}
      aria-label={`Test ${record.name}`}
    >
      Test
    </Button>
  );
}

function useTestKey(slug: string) {
  const command = useServerFn(testStoredKey);
  const test = useMutation({ mutationFn: command });
  const { mutate } = test;
  const run = useCallback(
    (target: { serviceId: string; name: string }) =>
      mutate({ data: { organizationSlug: slug, ...target } }),
    [mutate, slug],
  );
  return {
    run,
    pending: test.isPending,
    name: test.variables?.data.name,
    failed: test.isError || test.data?.status === "error",
    answer: test.data,
  };
}

function testSentence(result: KeyTestResult): { works: boolean; text: string } {
  if (result.outcome === "unreachable") {
    return { works: false, text: `Could not reach ${result.host}` };
  }
  const { status } = result;
  if (status >= 200 && status < 300) return { works: true, text: `Works (${String(status)})` };
  if (status === 401 || status === 403) {
    return { works: false, text: `Refused (${String(status)})` };
  }
  return { works: false, text: `Answered ${String(status)}` };
}

function KeyTestReport({ test }: { test: ReturnType<typeof useTestKey> }) {
  const { answer, name, failed, pending } = test;
  if (pending || name === undefined) return null;
  const title = `Test of ${name}`;
  if (failed || answer?.status !== "ok") {
    return <FailureAlert title={title} error={answer} fallback="Hub couldn't test the key." />;
  }
  const { works, text } = testSentence(answer.data);
  return works ? (
    <NoticeAlert tone="success" title={title}>
      {text}
    </NoticeAlert>
  ) : (
    <FailureAlert title={title} error={text} fallback={text} />
  );
}

function ServiceKeyMenu({ onSelect }: { onSelect: (editing: Editing) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline">
          Add a service key
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {SERVICES.map((service) => (
          <ServiceKeyItem key={service.id} service={service} onSelect={onSelect} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ServiceKeyItem({
  service,
  onSelect,
}: {
  service: ServiceDefinition;
  onSelect: (editing: Editing) => void;
}) {
  const select = useCallback(
    () => onSelect({ name: service.keyName, hosts: service.hosts.join(", "), service }),
    [onSelect, service],
  );
  return <DropdownMenuItem onSelect={select}>{service.name}</DropdownMenuItem>;
}
