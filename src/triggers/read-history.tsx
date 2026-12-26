import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useMemo, useState } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import { CodeBlock } from "../components/app/copy-field.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { formatAbsolute } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import { useSnapshotQuery } from "../queries/index.js";
import { restoreTrigger, triggerHistory } from "./functions.js";
import type { TriggerHistoryVersion } from "./history.js";
import type { TriggerReadScope } from "./read-runs.js";

type HistoryProps = TriggerReadScope & { name: string; enabled: boolean };

/** A run's page links here as `#version-4`. */
function linkedVersion(hash: string): number | undefined {
  const found = /^version-([1-9]\d{0,8})$/u.exec(hash);
  return found === null ? undefined : Number(found[1]);
}

/** Every saved version of a trigger, what each changed, and putting an earlier one back. */
export function TriggerHistory(props: HistoryProps) {
  const { organizationSlug, triggerId } = props;
  const linked = linkedVersion(useLocation({ select: (location) => location.hash }));
  // Each entry is one page further back; a linked version opens the page that starts with it.
  const [pages, setPages] = useState<number[]>(linked === undefined ? [] : [linked + 1]);
  const before = pages.at(-1);
  const load = useServerFn(triggerHistory);
  const history = useSnapshotQuery({
    queryKey: ["triggers", organizationSlug, "history", triggerId, before ?? "newest"],
    queryFn: () =>
      load({
        data: { organizationSlug, triggerId, ...(before === undefined ? {} : { before }) },
      }),
    withholdAfterRefusal: true,
  });
  // A restore makes a new version, which only the newest page shows.
  const showNewest = useCallback(() => setPages([]), []);
  const restore = useRestore(props, showNewest);
  const { reset } = restore.mutation;
  const older = history.data?.olderBefore ?? null;
  const turn = useCallback(
    (next: (current: number[]) => number[]) => {
      reset();
      setPages(next);
    },
    [reset],
  );
  return (
    <Section title="History">
      {history.status === "pending" ? <LoadingLine>Loading history</LoadingLine> : null}
      {history.status === "pending" || history.data !== undefined ? null : (
        <FailureAlert
          title="History unavailable"
          error={history.error}
          fallback="Hub couldn't load this trigger's history."
          onRetry={history.refetch}
        />
      )}
      {history.data?.versions.map((version) => (
        <Version
          key={version.version}
          version={version}
          activeRevisionId={history.data.activeRevisionId}
          trigger={props}
          restore={restore}
          linked={version.version === linked}
        />
      ))}
      <HistoryPager newest={before === undefined} older={older} turn={turn} />
    </Section>
  );
}

function HistoryPager({
  newest,
  older,
  turn,
}: {
  newest: boolean;
  older: number | null;
  turn: (next: (current: number[]) => number[]) => void;
}) {
  const showNewer = useCallback(() => turn((current) => current.slice(0, -1)), [turn]);
  const showOlder = useCallback(() => {
    if (older !== null) turn((current) => [...current, older]);
  }, [older, turn]);
  if (newest && older === null) return null;
  return (
    <div className="flex justify-between gap-2">
      <Button type="button" variant="outline" disabled={newest} onClick={showNewer}>
        Newer
      </Button>
      <Button type="button" variant="outline" disabled={older === null} onClick={showOlder}>
        Older
      </Button>
    </div>
  );
}

function useRestore({ organizationSlug, triggerId }: HistoryProps, restored: () => void) {
  const command = useServerFn(restoreTrigger);
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (input: { version: number; activeRevisionId: string }) => {
      const answer = await command({ data: { organizationSlug, triggerId, ...input } });
      return { version: input.version, answer };
    },
    onSuccess: async ({ version, answer }) => {
      if (answer.status === "ok") {
        restored();
        toast({
          id: `trigger-restored:${organizationSlug}`,
          scope: organizationSlug,
          title: `Version ${version} restored`,
        });
      }
      // A refusal can mean the history on screen is out of date, so both outcomes read it again.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] }),
        queryClient.invalidateQueries({ queryKey: ["trigger-limits", organizationSlug] }),
      ]);
    },
  });
  const answer = mutation.data?.answer;
  const failure = answer?.status === "error" ? answer : mutation.error;
  const failedVersion = failure ? mutation.variables?.version : undefined;
  return { mutation, failure, failedVersion };
}

function scrollToVersion(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

function Version({
  version,
  activeRevisionId,
  trigger,
  restore,
  linked,
}: {
  version: TriggerHistoryVersion;
  activeRevisionId: string;
  trigger: HistoryProps;
  restore: ReturnType<typeof useRestore>;
  linked: boolean;
}) {
  const [open, setOpen] = useState(linked);
  const number = version.version;
  // The exact time, since a phone has no hover to show it behind "yesterday".
  const saved = useMemo(
    () => (
      <time dateTime={version.createdAt} className="text-xs text-muted-foreground">
        {formatAbsolute(version.createdAt)}
      </time>
    ),
    [version.createdAt],
  );
  const by = `${version.current ? "Current. " : ""}Saved by ${version.savedBy}`;
  return (
    <div ref={linked ? scrollToVersion : undefined}>
      <Disclosure
        id={`version-${number}`}
        open={open}
        onOpenChange={setOpen}
        title={`Version ${number}`}
        description={version.sameAs === null ? by : `${by}. ${version.sameAs}`}
        status={saved}
      >
        <VersionBody
          version={version}
          activeRevisionId={activeRevisionId}
          trigger={trigger}
          restore={restore}
        />
      </Disclosure>
    </div>
  );
}

function VersionBody({
  version,
  activeRevisionId,
  trigger,
  restore,
}: {
  version: TriggerHistoryVersion;
  activeRevisionId: string;
  trigger: HistoryProps;
  restore: ReturnType<typeof useRestore>;
}) {
  const number = version.version;
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm text-muted-foreground">
        {number === 1 ? "As first saved." : `Changes from version ${number - 1}.`}
      </p>
      {version.changes === "" ? (
        <p className="text-sm">The document did not change.</p>
      ) : (
        <CodeBlock label={`Changes in version ${number}`}>{version.changes}</CodeBlock>
      )}
      {version.current || version.restore === "" ? null : (
        <RestoreVersion
          version={version}
          activeRevisionId={activeRevisionId}
          trigger={trigger}
          restore={restore}
        />
      )}
      {restore.failedVersion === number ? (
        <FailureAlert
          title={`Version ${number} not restored`}
          error={restore.failure}
          fallback="Hub couldn't restore this version."
        />
      ) : null}
    </div>
  );
}

function RestoreVersion({
  version,
  activeRevisionId,
  trigger,
  restore: { mutation },
}: {
  version: TriggerHistoryVersion;
  activeRevisionId: string;
  trigger: HistoryProps;
  restore: ReturnType<typeof useRestore>;
}) {
  const [open, setOpen] = useState(false);
  const { mutate } = mutation;
  const number = version.version;
  const confirm = useCallback(
    () => mutate({ version: number, activeRevisionId }),
    [mutate, number, activeRevisionId],
  );
  const changes = useMemo(
    () => <CodeBlock label="What restoring changes">{version.restore}</CodeBlock>,
    [version.restore],
  );
  return (
    <div>
      <ConfirmAction
        label="Restore"
        size="default"
        busy={mutation.isPending}
        title={`Restore version ${number} of ${trigger.name}?`}
        description={`This saves it as a new version. The trigger stays ${trigger.enabled ? "on" : "off"}, and a pause from a limit ends, as with any save.`}
        detail={changes}
        open={open}
        onOpenChange={setOpen}
        confirmLabel="Restore version"
        cancelLabel="Cancel"
        onConfirm={confirm}
      />
    </div>
  );
}
