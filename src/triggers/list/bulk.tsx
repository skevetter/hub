import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState } from "react";

import { ConfirmAction } from "../../components/app/confirm-action.js";
import { FailureAlert } from "../../components/app/failure-alert.js";
import { SelectionBar, type RowSelection } from "../../components/app/selection.js";
import { toast } from "../../components/app/toast-store.js";
import type { TriggerBulkAction, TriggerBulkResult } from "../bulk-contract.js";
import type { BrowserTrigger } from "../editor/state.js";
import { bulkTriggers } from "../functions.js";
import { canceledRunsSentence, useUnstartedRunCount } from "../unstarted-runs.js";

const NONE: ReadonlySet<string> = new Set();

const ACTIONS: Record<
  TriggerBulkAction,
  { label: string; past: string; effect: string; destructive: boolean }
> = {
  enable: {
    label: "Turn on",
    past: "Turned on",
    effect: "Their events start runs again.",
    destructive: false,
  },
  disable: {
    label: "Turn off",
    past: "Turned off",
    effect: "Their events stop starting runs.",
    destructive: false,
  },
  delete: {
    label: "Delete",
    past: "Deleted",
    effect:
      "They stop running, their webhook keys are revoked and they leave the trigger list. Past runs stay in Activity. You can't undo this.",
    destructive: true,
  },
};

/** Runs one action on the triggers given, then keeps selected the ones that did not change. */
function useBulkCommand(
  organizationSlug: string,
  keepSelected: (ids: ReadonlySet<string>) => void,
) {
  const command = useServerFn(bulkTriggers);
  const queryClient = useQueryClient();
  const run = useMutation({
    mutationFn: async ({
      action,
      targets,
    }: {
      action: TriggerBulkAction;
      targets: readonly BrowserTrigger[];
    }) => {
      const answer = await command({
        data: { organizationSlug, action, ids: targets.map(({ id }) => id) },
      });
      return { answer, action, targets };
    },
    onSuccess: async ({ answer, action, targets }) => {
      if (answer.status !== "ok") return;
      const failed = answer.data.results.filter(isFailure);
      // What could not change stays selected, ready to try again or to open.
      keepSelected(new Set(failed.flatMap(({ id }) => (id === null ? [] : [id]))));
      if (failed.length === 0) {
        toast({
          id: `triggers-bulk:${organizationSlug}`,
          scope: organizationSlug,
          title: `${ACTIONS[action].past} ${countOf(targets.length)}`,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] });
    },
  });
  return run;
}

/**
 * Which triggers on this page are selected, and what was last done to a selection. `page` names
 * the filters and position on screen, so a selection never follows the reader to other rows.
 */
export function useTriggerBulk({
  organizationSlug,
  page,
  triggers,
}: {
  organizationSlug: string;
  page: string;
  triggers: readonly BrowserTrigger[];
}) {
  const [selection, setSelection] = useState({ page, ids: NONE });
  const ids = selection.page === page ? selection.ids : NONE;
  const selected = triggers.filter(({ id }) => ids.has(id));
  const run = useBulkCommand(organizationSlug, (stillSelected) =>
    setSelection({ page, ids: stillSelected }),
  );
  const toggle = useCallback(
    (id: string, checked: boolean) =>
      setSelection((previous) => {
        const next = new Set(previous.page === page ? previous.ids : NONE);
        if (checked) next.add(id);
        else next.delete(id);
        return { page, ids: next };
      }),
    [page],
  );
  const toggleAll = useCallback(
    (checked: boolean) =>
      setSelection({ page, ids: checked ? new Set(triggers.map(({ id }) => id)) : NONE }),
    [page, triggers],
  );
  const rowSelection = (trigger: BrowserTrigger): RowSelection => ({
    label: `Select ${trigger.name}`,
    checked: ids.has(trigger.id),
    onChange: (checked) => toggle(trigger.id, checked),
  });
  return { organizationSlug, shown: triggers.length, selected, toggleAll, rowSelection, run };
}

type TriggerBulk = ReturnType<typeof useTriggerBulk>;

export function TriggerBulkBar({ bulk }: { bulk: TriggerBulk }) {
  if (bulk.shown === 0) return null;
  return (
    <SelectionBar
      id="triggers-select-all"
      shown={bulk.shown}
      selected={bulk.selected.length}
      onToggleAll={bulk.toggleAll}
    >
      {(["enable", "disable", "delete"] as const).map((action) => (
        <BulkAction key={action} action={action} bulk={bulk} />
      ))}
    </SelectionBar>
  );
}

function BulkAction({
  action,
  bulk: { organizationSlug, selected, run },
}: {
  action: TriggerBulkAction;
  bulk: TriggerBulk;
}) {
  const { label, effect, destructive } = ACTIONS[action];
  const [open, setOpen] = useState(false);
  // Turning off cancels the waiting runs of the ones still on; deleting, of every one.
  const canceling =
    action === "enable" ? [] : selected.filter((t) => action === "delete" || t.enabled);
  const counted = useUnstartedRunCount(
    organizationSlug,
    canceling.map(({ id }) => id),
    open && canceling.length > 0,
  );
  const count = canceling.length === 0 ? 0 : counted;
  const canceled = count === undefined ? "" : canceledRunsSentence(count);
  const subject = selected.length === 1 ? selected[0]?.name : countOf(selected.length);
  return (
    <ConfirmAction
      label={label}
      destructive={destructive}
      busy={run.isPending}
      title={`${label} ${subject ?? ""}?`}
      description={[effect, canceled, `${namesOf(selected)}.`].filter(Boolean).join(" ")}
      open={open}
      onOpenChange={setOpen}
      confirmDisabled={count === undefined}
      confirmLabel={`${label} ${countOf(selected.length)}`}
      cancelLabel="Cancel"
      onConfirm={() => run.mutate({ action, targets: selected })}
    />
  );
}

/** Says what did not change and why; a change that worked for every trigger is only a toast. */
export function TriggerBulkOutcome({ bulk: { run } }: { bulk: TriggerBulk }) {
  if (run.isError) {
    return (
      <FailureAlert
        title="Triggers weren't changed"
        error={run.error}
        fallback="Hub couldn't change these triggers."
      />
    );
  }
  if (run.data === undefined) return null;
  const { answer, action, targets } = run.data;
  if (answer.status !== "ok") {
    return (
      <FailureAlert
        title="Triggers weren't changed"
        error={answer}
        fallback="Hub couldn't change these triggers."
      />
    );
  }
  const failed = answer.data.results.filter(isFailure);
  if (failed.length === 0) return null;
  const names = new Map(targets.map(({ id, name }) => [id, name]));
  return (
    <FailureAlert
      title={`${ACTIONS[action].past} ${String(targets.length - failed.length)} of ${countOf(targets.length)}`}
      error={null}
      fallback={`${countOf(failed.length)} didn't change.`}
      details={
        <ul className="grid gap-1">
          {failed.map((result) => (
            <li key={result.id ?? result.name}>
              {names.get(result.id ?? "") ?? result.name}: {reasonFor(result)}
            </li>
          ))}
        </ul>
      }
    />
  );
}

function isFailure({ status }: TriggerBulkResult): boolean {
  return status === "failed" || status === "not_found";
}

function reasonFor({ status, message }: TriggerBulkResult): string {
  if (status === "not_found") return "It no longer exists.";
  return message ?? "Hub couldn't change this trigger.";
}

function countOf(count: number): string {
  return `${String(count)} ${count === 1 ? "trigger" : "triggers"}`;
}

/** The first ten by name, so a long selection still fits the dialog. */
function namesOf(triggers: readonly BrowserTrigger[]): string {
  const names = triggers.slice(0, 10).map(({ name }) => name);
  const rest = triggers.length - names.length;
  return rest === 0 ? names.join(", ") : `${names.join(", ")} and ${String(rest)} more`;
}
