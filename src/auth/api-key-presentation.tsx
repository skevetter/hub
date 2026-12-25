import { useCallback, useMemo, useState } from "react";
import { ConfirmMenuItem } from "../components/app/confirm-action.js";
import { CopyBlock, CopyField } from "../components/app/copy-field.js";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { useBefore } from "../components/app/clock.js";
import { DataCell, DataRow, DataTable } from "../components/app/data-table.js";
import { EmptyState } from "../components/app/empty-state.js";
import { FailureAlert, WarningAlert } from "../components/app/failure-alert.js";
import { FormField } from "../components/app/form-field.js";
import { LoadingLine } from "../components/app/loading.js";
import { formatAbsolute, RelativeTime } from "../components/app/relative-time.js";
import { RowActions } from "../components/app/row-actions.js";
import { SummaryPanel, type SummaryRow } from "../components/app/summary-panel.js";
import { TwoLine } from "../components/app/two-line.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import { DropdownMenuItem } from "../components/ui/dropdown-menu.js";
import { StateBlock } from "../components/app/state-block.js";
import { useWebhookKeyStatus } from "../triggers/use-webhook-key-status.js";
import { webhookKeyState } from "../triggers/webhook-keys-model.js";
import { FieldDescription, FieldError } from "../components/ui/field.js";
import type { Snapshot } from "../queries/index.js";
import { signerUrl, webhookCurl } from "../webhooks/contract.js";
import {
  apiKeyCreateSchema,
  defaultApiKeyActor,
  type ApiKeyRevokedReason,
  type ApiKeyScope,
  type SignatureProfile,
  type WebhookSigningSummary,
} from "./api-key-contract.js";
import { SIGNATURE_PROFILE_LABELS } from "../webhooks/signer-presets.js";

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  actor: string | null;
  allowedTriggers: string[] | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedReason: ApiKeyRevokedReason | null;
  expiresAt: string | null;
  authentication?: WebhookSigningSummary | undefined;
}

const REVOKED_REASON_LABELS: Record<ApiKeyRevokedReason, string> = {
  creator_lost_manager_access: "Revoked: its creator lost manager access",
};

function keySecondaryLine(record: ApiKeyRecord): string {
  if (record.revokedReason !== null) return REVOKED_REASON_LABELS[record.revokedReason];
  return record.authentication === undefined
    ? record.prefix
    : SIGNATURE_PROFILE_LABELS[record.authentication.profile];
}

export const SCOPE_OPTIONS = [
  {
    value: "projects:read",
    label: "List projects",
    description: "List active projects in the organization.",
  },
  {
    value: "configuration:validate",
    label: "Validate configuration",
    description: "Validate configuration without creating a revision.",
  },
  {
    value: "configuration:install",
    label: "Install configuration",
    description: "Replace and activate a project's configuration.",
  },
  {
    value: "runs:dispatch",
    label: "Start runs",
    description: "Dispatch manual runs for a project.",
  },
  {
    value: "runs:read",
    label: "Read runs",
    description: "List runs and read their steps, outputs and timelines.",
  },
  {
    value: "events:send",
    label: "Send events",
    description: "Send authenticated events to webhook triggers as this key's actor.",
  },
  {
    value: "daemons:enroll",
    label: "Enroll daemons",
    description: "Issue a daemon enrollment token.",
  },
] as const;

export const API_KEY_COLUMNS = [
  { header: "Status", lead: true },
  { header: "Name", fill: true },
  { header: "Last used" },
  { header: "", align: "end" as const },
];

const EMPTY_API_KEYS = {
  title: "No API keys",
  description:
    "Create a key to send events, install configuration, start runs, or enroll daemons from automation.",
};

const TRIGGER_LIST_FAILURE =
  "Hub did not receive the trigger list. Check your connection and reload, or enter trigger names below.";

export type ApiKeyTriggerChoices = Snapshot<{ names: string[] }>;
export type ApiKeySigningAvailability = "enabled" | "disabled" | "unavailable";
export type ApiKeyReveal =
  | { secret: string }
  /** A signed webhook key. No secret is shown when the sender provided it. */
  | { signingSecret?: string; keyId: string; trigger: string; profile: SignatureProfile };
export type ApiKeyWebhookSettings = Snapshot<{ baseUrl: string }>;

export function apiKeyFormPayload(form: FormData, signing = false) {
  if (signing) {
    const filled = ["header", "prefix", "secret"].flatMap((field) => {
      const value = form.get(field);
      return typeof value === "string" && value !== "" ? [[field, value] as const] : [];
    });
    return apiKeyCreateSchema.safeParse({
      name: form.get("name"),
      actor: form.get("actor"),
      scopes: ["events:send"],
      authentication: {
        mode: "hmac",
        profile: form.get("profile"),
        targetTriggerId: form.get("targetTriggerId"),
        secretSource: form.get("secretSource"),
        ...Object.fromEntries(filled),
      },
    });
  }
  const actor = form.get("actor");
  const names = form
    .getAll("allowedTriggers")
    .flatMap((value) => (typeof value === "string" ? value.split(/[\s,]+/u).filter(Boolean) : []));
  return apiKeyCreateSchema.safeParse({
    name: form.get("name"),
    scopes: form.getAll("scopes"),
    actor: actor === "" ? null : actor,
    allowedTriggers: names.length === 0 ? null : names,
  });
}

export function ApiKeyFormFields({
  name,
  actorOverride,
  scopes,
  triggers,
  scopeError,
  onNameChange,
  onActorChange,
  onScopeChange,
  signingTarget,
}: {
  name: string;
  actorOverride: string | undefined;
  scopes: readonly ApiKeyScope[];
  triggers: ApiKeyTriggerChoices;
  scopeError: string | undefined;
  onNameChange: (name: string) => void;
  onActorChange: (actor: string) => void;
  onScopeChange: (scope: ApiKeyScope, checked: boolean) => void;
  signingTarget?: React.ReactNode;
}) {
  return (
    <>
      <FormField
        kind="text"
        id="api-key-name"
        name="name"
        label="Name"
        required
        maxLength={100}
        value={name}
        onChange={onNameChange}
      />
      <FormField
        kind="text"
        id="api-key-actor"
        name="actor"
        label="Actor"
        description="Defaults to a slug of the key name. Use up to 63 lowercase letters, numbers, dots, underscores or hyphens, starting with a letter or number. Required to send events; include this actor in the trigger's from_users."
        value={actorOverride ?? defaultApiKeyActor(name)}
        onChange={onActorChange}
        required={scopes.includes("events:send")}
        pattern={"[a-z0-9][a-z0-9_.\\-]{0,62}"}
        maxLength={63}
      />
      {signingTarget ?? renderBearerKeyFields(scopes, triggers, scopeError, onScopeChange)}
    </>
  );
}

function renderBearerKeyFields(
  scopes: readonly ApiKeyScope[],
  triggers: ApiKeyTriggerChoices,
  scopeError: string | undefined,
  onScopeChange: (scope: ApiKeyScope, checked: boolean) => void,
) {
  return (
    <>
      <fieldset className="grid gap-3">
        <legend>Scopes</legend>
        <div className="grid gap-3">
          {SCOPE_OPTIONS.map((option) => (
            <ScopeOption
              key={option.value}
              option={option}
              checked={scopes.includes(option.value)}
              onChange={onScopeChange}
            />
          ))}
        </div>
        {scopeError === undefined ? (
          <FieldDescription>Select at least one scope.</FieldDescription>
        ) : (
          <FieldError>{scopeError}</FieldError>
        )}
      </fieldset>
      <ApiKeyTriggerField triggers={triggers} />
    </>
  );
}

function ScopeOption({
  option,
  checked,
  onChange,
}: {
  option: (typeof SCOPE_OPTIONS)[number];
  checked: boolean;
  onChange: (scope: ApiKeyScope, checked: boolean) => void;
}) {
  const change = useCallback(
    (selected: boolean) => onChange(option.value, selected),
    [onChange, option.value],
  );
  return (
    <CheckboxField
      id={`api-key-scope-${option.value}`}
      name="scopes"
      value={option.value}
      label={option.label}
      description={option.description}
      checked={checked}
      onChange={change}
    />
  );
}

export function ApiKeyTriggerField({ triggers }: { triggers: ApiKeyTriggerChoices }) {
  if (triggers.status === "pending") {
    return (
      <FormField
        kind="text"
        id="api-key-triggers"
        name="allowedTriggers"
        label="Allowed triggers"
        value="Loading triggers..."
        disabled
        description="Leave the selection empty to allow any trigger this actor may reach."
      />
    );
  }
  if (triggers.status === "error") {
    return (
      <>
        <FailureAlert
          title="Triggers unavailable"
          error={triggers.error}
          fallback={TRIGGER_LIST_FAILURE}
        />
        <FormField
          kind="text"
          id="api-key-triggers"
          name="allowedTriggers"
          label="Allowed triggers"
          placeholder="build-finished, deploy-ready"
          description="Enter up to 50 unique trigger names, separated by commas or spaces. Names start with a lowercase letter and contain lowercase letters, numbers, hyphens or underscores. Leave empty to allow any trigger this actor may reach."
        />
      </>
    );
  }
  return (
    <fieldset className="grid gap-3">
      <legend>Allowed triggers</legend>
      <FieldDescription>
        Leave the selection empty to allow any trigger this actor may reach.
      </FieldDescription>
      {triggers.data.names.length === 0 ? (
        <EmptyState
          title="No webhook triggers"
          description="Create a manual.run trigger first to choose it here. You can still create this key now."
        />
      ) : (
        <div className="grid max-h-48 gap-3 overflow-y-auto">
          {triggers.data.names.map((name) => (
            <CheckboxField
              key={name}
              id={`api-key-trigger-${name}`}
              name="allowedTriggers"
              value={name}
              label={name}
            />
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function ApiKeyTable({
  records,
  canManage,
  busy,
  onRevoke,
  signingAvailability = "disabled",
  onRotate,
  onRetire,
  onReplaceSecret,
  now,
}: {
  records: ApiKeyRecord[];
  now?: number;
  signingAvailability?: ApiKeySigningAvailability;
  onRotate?: (record: ApiKeyRecord) => void;
  onRetire?: (id: string, versionId: string) => void;
  onReplaceSecret?: (record: ApiKeyRecord) => void;
  canManage: boolean;
  busy: boolean;
  onRevoke: (input: { data: { id: string } }) => void;
}) {
  return (
    <DataTable
      label="API keys"
      columns={API_KEY_COLUMNS}
      isEmpty={records.length === 0}
      empty={EMPTY_API_KEYS}
    >
      {records.map((record) => (
        <ApiKeyRow
          key={record.id}
          record={record}
          now={now}
          canManage={canManage}
          busy={busy}
          onRevoke={onRevoke}
          signingAvailability={signingAvailability}
          onRotate={onRotate}
          onRetire={onRetire}
          onReplaceSecret={onReplaceSecret}
        />
      ))}
    </DataTable>
  );
}

interface ApiKeyRowProps {
  record: ApiKeyRecord;
  now: number | undefined;
  signingAvailability: ApiKeySigningAvailability;
  onRotate: ((record: ApiKeyRecord) => void) | undefined;
  onRetire: ((id: string, versionId: string) => void) | undefined;
  onReplaceSecret: ((record: ApiKeyRecord) => void) | undefined;
  canManage: boolean;
  busy: boolean;
  onRevoke: (input: { data: { id: string } }) => void;
}

function ApiKeyRow(props: ApiKeyRowProps) {
  const { record, now, canManage, busy, onRevoke, signingAvailability, onRotate, onRetire } = props;
  const { onReplaceSecret } = props;
  const revoke = useCallback(() => onRevoke({ data: { id: record.id } }), [onRevoke, record.id]);
  const auth = record.authentication;
  const previousDeadline = auth?.previousAcceptUntil;
  const overlapActive = useActiveOverlap(previousDeadline);
  const status = useWebhookKeyStatus(record, now);
  const rotate = useCallback(() => onRotate?.(record), [onRotate, record]);
  const replaceSecret = useCallback(() => onReplaceSecret?.(record), [onReplaceSecret, record]);
  const retire = useCallback(() => {
    const id = auth?.previousVersionId;
    if (id != null) onRetire?.(record.id, id);
  }, [auth?.previousVersionId, onRetire, record.id]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const openDetails = useCallback(() => setDetailsOpen(true), []);
  const authentication = useMemo(
    () => ({ auth, signingAvailability, previousDeadline, overlapActive }),
    [auth, signingAvailability, previousDeadline, overlapActive],
  );
  return (
    <DataRow>
      <DataCell>
        <StateBlock state={webhookKeyState(status)} />
      </DataCell>
      <DataCell>
        <TwoLine
          primary={record.name}
          secondary={keySecondaryLine(record)}
          mono={auth === undefined && record.revokedReason === null}
        />
      </DataCell>
      <DataCell muted>
        {record.lastUsedAt === null ? "Never" : <RelativeTime value={record.lastUsedAt} />}
      </DataCell>
      <DataCell>
        {renderApiKeyActions({
          record,
          manage: record.revokedAt === null && canManage,
          signing: { auth, availability: signingAvailability, overlapActive, busy },
          handlers: { openDetails, rotate, retire, revoke, replaceSecret },
        })}
        <ApiKeyDetails
          record={record}
          authentication={authentication}
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
        />
      </DataCell>
    </DataRow>
  );
}

export interface ApiKeyAuthentication {
  auth: ApiKeyRecord["authentication"];
  signingAvailability: ApiKeySigningAvailability;
  previousDeadline: string | null | undefined;
  overlapActive: boolean;
}

export function ApiKeyDetails({
  record,
  authentication,
  open,
  onOpenChange,
}: {
  record: ApiKeyRecord;
  authentication: ApiKeyAuthentication;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{record.name}</DialogTitle>
          <DialogDescription>API key details</DialogDescription>
        </DialogHeader>
        <SummaryPanel label="API key" inline rows={apiKeyDetailRows(record, authentication)} />
      </DialogContent>
    </Dialog>
  );
}

export function apiKeyDetailRows(
  record: ApiKeyRecord,
  authentication: ApiKeyAuthentication,
): SummaryRow[] {
  return [
    { label: "Authentication", value: renderApiKeyAuthentication(record, authentication) },
    {
      label: "Scopes",
      value: record.scopes
        .map((scope) => SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? scope)
        .join(", "),
    },
    { label: "Actor", value: record.actor ?? "none" },
    { label: "Allowed triggers", value: allowedTriggerLabel(record.allowedTriggers) },
    { label: "Created", value: <RelativeTime value={record.createdAt} /> },
  ];
}

function allowedTriggerLabel(triggers: ApiKeyRecord["allowedTriggers"]): string {
  if (triggers === null) return "All";
  return triggers.length === 0 ? "None" : triggers.join(", ");
}

function renderApiKeyAuthentication(
  record: ApiKeyRecord,
  { auth, signingAvailability, previousDeadline, overlapActive }: ApiKeyAuthentication,
) {
  return auth === undefined ? (
    <TwoLine primary="Bearer token" secondary={record.prefix} mono />
  ) : (
    <TwoLine
      primary={SIGNATURE_PROFILE_LABELS[auth.profile]}
      secondary={signingStatus(auth, record.revokedAt, {
        signingAvailability,
        previousDeadline,
        overlapActive,
      })}
    />
  );
}

function renderApiKeyActions({
  record,
  manage,
  signing,
  handlers,
}: {
  record: ApiKeyRecord;
  manage: boolean;
  signing: SigningActions;
  handlers: Record<"openDetails" | "rotate" | "retire" | "revoke" | "replaceSecret", () => void>;
}) {
  const { openDetails, rotate, retire, revoke, replaceSecret } = handlers;
  return (
    <RowActions label={`Actions for ${record.name}`}>
      <DropdownMenuItem onSelect={openDetails}>View details</DropdownMenuItem>
      {manage ? renderSigningActions(signing, { rotate, retire, replaceSecret }) : null}
      {manage ? (
        <ConfirmMenuItem
          label="Revoke"
          destructive
          title={`Revoke ${record.name}?`}
          description="Any automation using this key stops working immediately. This cannot be undone."
          confirmLabel="Revoke key"
          cancelLabel="Cancel"
          busy={signing.busy}
          onConfirm={revoke}
        />
      ) : null}
    </RowActions>
  );
}

interface SigningActions {
  auth: ApiKeyRecord["authentication"];
  availability: ApiKeySigningAvailability;
  overlapActive: boolean;
  busy: boolean;
}

function renderSigningActions(
  { auth, availability, overlapActive, busy }: SigningActions,
  {
    rotate,
    retire,
    replaceSecret,
  }: { rotate: () => void; retire: () => void; replaceSecret: () => void },
) {
  if (availability !== "enabled") return null;
  return (
    <>
      {auth?.secretSource === "provided" ? (
        <DropdownMenuItem disabled={busy} onSelect={replaceSecret}>
          Replace secret
        </DropdownMenuItem>
      ) : null}
      {auth?.currentVersionId != null && !overlapActive ? (
        <DropdownMenuItem disabled={busy} onSelect={rotate}>
          Rotate signing secret
        </DropdownMenuItem>
      ) : null}
      {auth?.previousVersionId != null ? (
        <ConfirmMenuItem
          label="Retire previous secret"
          title="Retire previous signing secret?"
          description={`Version ${auth.previousVersionId} will stop working immediately. Retire it before rotating again during an overlap.`}
          confirmLabel="Retire previous secret"
          cancelLabel="Cancel"
          destructive
          busy={busy}
          onConfirm={retire}
        />
      ) : null}
    </>
  );
}

function signingStatus(
  auth: WebhookSigningSummary,
  revokedAt: string | null,
  {
    signingAvailability: availability,
    previousDeadline: deadline,
    overlapActive: active,
  }: Omit<ApiKeyAuthentication, "auth">,
): React.ReactNode {
  const resting = auth.header === null ? "Signed webhook" : auth.header;
  if (revokedAt !== null) return resting;
  if (availability === "disabled") return "Signature authentication disabled";
  if (availability === "unavailable") return "Signature authentication unavailable";
  if (deadline == null) return resting;
  if (!active) return "Previous version expired";
  return (
    <>
      Previous expires <RelativeTime value={deadline} />
    </>
  );
}

function useActiveOverlap(deadline: string | null | undefined): boolean {
  return useBefore(deadline == null ? Number.NaN : new Date(deadline).getTime());
}

export function signingOverlapDeadline(value: string): string {
  return `${formatAbsolute(value)} local time (${value} UTC)`;
}

export function SignerRevealContent({
  reveal,
  settings,
}: {
  reveal: Extract<ApiKeyReveal, { keyId: string }>;
  settings: ApiKeyWebhookSettings;
}) {
  return (
    <>
      {reveal.signingSecret === undefined ? null : (
        <>
          <WarningAlert title="Save this signing secret now">
            This secret cannot be recovered after you close this dialog.
          </WarningAlert>
          <CopyField
            label="Signing secret"
            value={reveal.signingSecret}
            copyLabel="Copy signing secret"
            focusOnMount
          />
        </>
      )}
      <CopyField label="Public signer id" value={reveal.keyId} copyLabel="Copy signer id" />
      <SignerAddress settings={settings} trigger={reveal.trigger} keyId={reveal.keyId} />
    </>
  );
}

function SignerAddress({
  settings,
  trigger,
  keyId,
}: {
  settings: ApiKeyWebhookSettings;
  trigger: string;
  keyId: string;
}) {
  if (settings.status === "pending") return <LoadingLine>Loading webhook address</LoadingLine>;
  if (settings.status === "error") {
    return (
      <FailureAlert
        title="Webhook address unavailable"
        error={settings.error}
        fallback="Find the webhook address in the signed webhook guide."
      />
    );
  }
  return (
    <CopyField
      label="Webhook URL"
      value={signerUrl(settings.data.baseUrl, trigger, keyId)}
      copyLabel="Copy webhook URL"
    />
  );
}

export function ApiKeySecretContent({
  secret,
  settings,
}: {
  secret: string;
  settings: ApiKeyWebhookSettings;
}) {
  return (
    <>
      <WarningAlert title="Save this key now">
        This secret cannot be recovered after you close this dialog.
      </WarningAlert>
      <CopyField label="Generated API key" value={secret} copyLabel="Copy API key" focusOnMount />
      <ApiKeyWebhookExample settings={settings} />
    </>
  );
}

function ApiKeyWebhookExample({ settings }: { settings: ApiKeyWebhookSettings }) {
  if (settings.status === "pending") {
    return <LoadingLine>Loading webhook address</LoadingLine>;
  }
  if (settings.status === "error") {
    return (
      <FailureAlert
        title="Webhook example unavailable"
        error={settings.error}
        fallback="Hub did not receive the webhook address. Check your connection and reload the page."
      />
    );
  }
  return (
    <>
      <FieldDescription>
        Replace your-trigger-name with a manual.run trigger name and set HUB_KEY to the secret
        above. The key needs the Send events scope.
      </FieldDescription>
      <CopyBlock
        label="Webhook example"
        value={webhookCurl(settings.data.baseUrl, "your-trigger-name")}
        action="Copy curl"
      />
    </>
  );
}
