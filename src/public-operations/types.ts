import type { ApprovalDecision } from "../workflows/wait-output.js";
import type { DecideWaitStep, WaitDecisionResult } from "../workflows/wait-step.js";
import type { RerunResult, RunReruns } from "../reruns/rerun.js";
import type { TestEventList, TestResult, TestRuns } from "../test-runs/service.js";
import type { ListRunsQuery, ListRunsResult, ReadRunResult, RunReads } from "./runs.js";
import type { OperationAuthorization } from "../auth/api-keys.js";
import type { StopRun, StopRunResult } from "../triggers/run-stop.js";
import type { HubBundleFile } from "../config/bundle.js";
import type {
  AcceptedTriggerRunRecord,
  BoundWebhookTrigger,
  ManualReceiptReplayTarget,
  TriggerRunRecord,
  ProviderEventReplayMetadata,
} from "../db/types.js";
import type { DeploymentProjectResolution } from "../project-deployments/index.js";
import type { StoredProjectConfiguration } from "../configuration/store.js";
import type { TriggerBulkAction, TriggerBulkResult } from "../triggers/bulk-contract.js";

export type PublicAuthorization = OperationAuthorization & {
  user?: { email?: string; emailVerified?: boolean };
};

export interface InstallConfigurationInput {
  projectSlug?: string | undefined;
  files: readonly HubBundleFile[];
}

type ValidateConfigurationInput = InstallConfigurationInput;

export type ValidateConfigurationResult =
  | { status: "valid"; projectSlug: string; valid: true; wouldCreateProject?: true }
  | { status: "project_not_found" }
  | { status: "invalid_bundle"; issues: readonly DomainIssue[] }
  | { status: "invalid_configuration"; issues: readonly DomainIssue[] }
  | InfrastructureUnavailable;

interface PublicProject {
  id: string;
  name: string;
  slug: string;
}

export type ListProjectsResult =
  | { status: "listed"; projects: readonly PublicProject[] }
  | InfrastructureUnavailable;

interface ConfigurationResources {
  daemons: readonly { id: string; slug: string }[];
  github: readonly {
    slug: string;
    accountLogin: string;
    accountType: string;
    repositories: readonly string[];
  }[];
  discord: readonly { slug: string; guildName: string }[];
  slack: readonly { slug: string; teamName: string }[];
  linear: readonly { slug: string; organizationName: string }[];
}

export type ListConfigurationResourcesResult =
  | ({ status: "listed" } & ConfigurationResources)
  | InfrastructureUnavailable;

interface SetupResources {
  github: readonly {
    slug: string;
    accountLogin: string;
    accountType: string;
    repositories: readonly string[];
  }[];
  discord: readonly { guildId: string; guildName: string }[];
  slack: readonly { teamId: string; teamName: string }[];
}

export type ListSetupResourcesResult =
  | ({ status: "listed" } & SetupResources)
  | InfrastructureUnavailable;

export type InstallConfigurationResult =
  | {
      status: "installed";
      projectSlug: string;
      versionId: string;
      version: number;
      active: true;
    }
  | { status: "project_not_found" }
  | { status: "invalid_bundle"; issues: readonly DomainIssue[] }
  | {
      status: "invalid_configuration";
      versionId: string;
      issues: readonly DomainIssue[];
    }
  | InfrastructureUnavailable;

export interface DispatchManualRunInput {
  projectSlug: string;
  expectedVersionId?: string | undefined;
  trigger: string;
  actor?: string | undefined;
  deliveryKey: string;
  input: unknown;
}

/** The event arrived while the trigger was busy, so `when_full: skip` recorded it and started nothing. */
interface SkippedDispatch {
  status: "skipped";
  deliveryKey: string;
  providerEventReceiptId: string;
  triggerRunId: string;
  configuredTriggerName: string;
  reason: string;
}

export type DispatchManualRunResult =
  | {
      status: "dispatched";
      deliveryKey: string;
      providerEventReceiptId: string;
      triggerRunId: string;
      configuredTriggerName: string;
      workflowStatus: AcceptedTriggerRunRecord["status"];
    }
  | SkippedDispatch
  | { status: "project_not_found" }
  | { status: "actor_forbidden"; reason?: "unverified_email" }
  | { status: "key_actor_required" }
  | { status: "daemon_offline" }
  | { status: "expected_configuration_not_current" }
  | { status: "configuration_not_found" }
  | { status: "trigger_not_found" }
  | {
      status: "invalid_input";
      providerEventReceiptId?: string;
      triggerRunId?: string;
      configuredTriggerName?: string;
      issues: readonly DomainIssue[];
    }
  | { status: "dispatch_conflict" }
  | InfrastructureUnavailable;

export interface ReceiveWebhookInput {
  trigger: string;
  deliveryKey: string;
  /** Set by the signer route. `digest` identifies the delivery: its body or its signed id. */
  signature?: { targetTriggerId: string; digest: string };
  input: string;
  data?: Readonly<Record<string, unknown>>;
}

export type ReceiveWebhookResult =
  | (Extract<DispatchManualRunResult, { status: "dispatched" }> & { duplicate: boolean })
  | (SkippedDispatch & { duplicate: boolean })
  | { status: "filtered"; duplicate: boolean }
  | Extract<DispatchManualRunResult, { status: "invalid_input" }>
  | {
      status:
        | "trigger_not_found"
        | "actor_forbidden"
        | "key_actor_required"
        | "trigger_busy"
        | "dispatch_conflict"
        | "infrastructure_unavailable";
    };

export type IssueEnrollmentTokenResult =
  | { status: "issued"; token: string; expiresAt: Date }
  | { status: "credential_revoked" }
  | InfrastructureUnavailable;

export interface DomainIssue {
  path: readonly (string | number)[];
  message: string;
}

export interface InfrastructureUnavailable {
  status: "infrastructure_unavailable";
}

interface TriggerYamlInput {
  yaml: string;
}

export type ValidateTriggerResult =
  | { status: "valid"; name: string; valid: true }
  | { status: "invalid_trigger"; issues: readonly DomainIssue[] }
  | InfrastructureUnavailable;

export type InstallTriggerResult =
  | {
      status: "installed";
      triggerId: string;
      name: string;
      revisionId: string;
      version: number;
      active: true;
    }
  | { status: "invalid_trigger"; issues: readonly DomainIssue[] }
  | InfrastructureUnavailable;

export interface PublicTrigger {
  id: string;
  name: string;
  enabled: boolean;
  format: "single_run" | "legacy_multistep";
  yaml: string;
}

export interface PublicTriggerSummary extends Omit<PublicTrigger, "yaml"> {
  event: string | null;
  lastRun: { id: string; status: string; createdAt: string } | null;
  lastRunNote: string | null;
}

interface TriggerRevisionsQuery {
  before?: number | undefined;
  limit: number;
}

interface TriggerRevisionPage {
  revisions: readonly {
    version: number;
    createdAt: string;
    savedBy: string;
    current: boolean;
    yaml: string;
  }[];
  nextBefore: number | null;
}

export type ListTriggerRevisionsResult =
  | ({ status: "revisions_listed" } & TriggerRevisionPage)
  | { status: "trigger_not_found" }
  | { status: "infrastructure_unavailable" };

interface ListTriggersQuery {
  view?: "full" | "summary" | undefined;
  name?: string | undefined;
}

export type ListTriggersResult =
  | { status: "listed"; triggers: readonly PublicTrigger[] }
  | { status: "summarized"; triggers: readonly PublicTriggerSummary[] }
  | InfrastructureUnavailable;

interface BulkTriggersInput {
  action: TriggerBulkAction;
  names: readonly string[];
}

export type BulkTriggersResult =
  | { status: "applied"; action: TriggerBulkAction; results: readonly TriggerBulkResult[] }
  | { status: "forbidden" }
  | InfrastructureUnavailable;

interface DecideStepInput {
  runId: string;
  stepId: string;
  decision: ApprovalDecision;
}

export type DecideStepResult = WaitDecisionResult | InfrastructureUnavailable;

export type ResumeTriggerResult =
  | { status: "resumed"; resumed: boolean }
  | { status: "trigger_not_found" }
  | InfrastructureUnavailable;

export interface PublicOperations {
  listRuns?(authorization: PublicAuthorization, query: ListRunsQuery): Promise<ListRunsResult>;
  getRun?(
    authorization: PublicAuthorization,
    runId: string,
    options?: { history?: boolean },
  ): Promise<ReadRunResult>;
  bulkTriggers?(
    authorization: PublicAuthorization,
    input: BulkTriggersInput,
  ): Promise<BulkTriggersResult>;
  stopRun?(
    authorization: PublicAuthorization,
    runId: string,
  ): Promise<StopRunResult | InfrastructureUnavailable>;
  decideStep?(
    authorization: PublicAuthorization,
    input: DecideStepInput,
  ): Promise<DecideStepResult>;
  listTriggerTestEvents?(
    authorization: PublicAuthorization,
    input: { name: string },
  ): Promise<TestEventList | InfrastructureUnavailable>;
  startTriggerTest?(
    authorization: PublicAuthorization,
    input: {
      name: string;
      receipt_id?: string | undefined;
      post_replies: boolean;
      idempotencyKey?: string | undefined;
    },
  ): Promise<TestResult | InfrastructureUnavailable>;
  rerunRun?(
    authorization: PublicAuthorization,
    input: { id: string; idempotencyKey?: string | undefined },
  ): Promise<RerunResult | InfrastructureUnavailable>;
  listTriggers(
    authorization: PublicAuthorization,
    query?: ListTriggersQuery,
  ): Promise<ListTriggersResult>;
  validateTrigger(
    authorization: PublicAuthorization,
    input: TriggerYamlInput,
  ): Promise<ValidateTriggerResult>;
  installTrigger(
    authorization: PublicAuthorization,
    input: TriggerYamlInput,
  ): Promise<InstallTriggerResult>;
  resumeTrigger?(authorization: PublicAuthorization, name: string): Promise<ResumeTriggerResult>;
  listTriggerRevisions?(
    authorization: PublicAuthorization,
    name: string,
    query: TriggerRevisionsQuery,
  ): Promise<ListTriggerRevisionsResult>;
  listProjects(authorization: PublicAuthorization): Promise<ListProjectsResult>;
  listConfigurationResources(
    authorization: PublicAuthorization,
  ): Promise<ListConfigurationResourcesResult>;
  listSetupResources(authorization: PublicAuthorization): Promise<ListSetupResourcesResult>;
  validateConfiguration(
    authorization: PublicAuthorization,
    input: ValidateConfigurationInput,
  ): Promise<ValidateConfigurationResult>;
  installConfiguration(
    authorization: PublicAuthorization,
    input: InstallConfigurationInput,
  ): Promise<InstallConfigurationResult>;
  dispatchManualRun(
    authorization: PublicAuthorization,
    input: DispatchManualRunInput,
  ): Promise<DispatchManualRunResult>;
  receiveWebhook(
    authorization: PublicAuthorization,
    input: ReceiveWebhookInput,
  ): Promise<ReceiveWebhookResult>;
  issueEnrollmentToken(authorization: PublicAuthorization): Promise<IssueEnrollmentTokenResult>;
}

export interface PublicOperationRepository {
  listActiveProjects(organizationId: string): Promise<readonly PublicProject[]>;
  listConfigurationResources(organizationId: string): Promise<ConfigurationResources>;
  listSetupResources(organizationId: string): Promise<SetupResources>;
  resolveWebhookProject(
    organizationId: string,
    triggerName: string,
  ): Promise<{ id: string; triggerId: string } | undefined>;
  findManualReceipt(
    organizationId: string,
    deliveryId: string,
  ): Promise<ProviderEventReplayMetadata | undefined>;
  authorizeSignedReceiptReplay(
    input: ManualReceiptReplayTarget & { organizationId: string; receiptId: string },
  ): Promise<void>;
  countActiveTriggerRuns(
    organizationId: string,
    projectId: string,
    triggerName: string,
  ): Promise<number>;
  resolveManualRunProject(
    organizationId: string,
    triggerName: string,
    projectSlug: string,
  ): Promise<{ status: "resolved"; id: string } | { status: "disabled" } | undefined>;
  resolveDeploymentProject(input: {
    organizationId: string;
    explicitProjectSlug?: string | undefined;
    bundleName?: string | undefined;
    dryRun: boolean;
  }): Promise<DeploymentProjectResolution>;
  findManualRun(
    organizationId: string,
    projectId: string,
    providerEventReceiptId: string,
    trigger: string,
  ): Promise<TriggerRunRecord | undefined>;
  issueEnrollmentToken(
    authorization: PublicAuthorization,
    input: { token: string; expiresAt: Date },
  ): Promise<"issued" | "credential_revoked" | "infrastructure_unavailable">;
}

export interface PublicOperationCapabilities {
  verifiedActorEmailRequired?: boolean;
  stopRun?: StopRun;
  decideWaitStep?: DecideWaitStep;
  runReruns?: RunReruns;
  testRuns?: TestRuns;
  runReads?: RunReads;
  triggerForOrganization?(organizationId: string): {
    list(): Promise<readonly PublicTrigger[]>;
    /** Undefined when no trigger has the name; false when it was not paused. */
    resume(name: string, resumedBy: string): Promise<boolean | undefined>;
    validate(yaml: string): Promise<{ name: string }>;
    /** Undefined when no trigger has the name. */
    revisions(name: string, page: TriggerRevisionsQuery): Promise<TriggerRevisionPage | undefined>;
    bulk(input: {
      action: TriggerBulkAction;
      names: readonly string[];
      userId: string | null;
      credentialId: string;
      credentialKind: "apiKey" | "cliCredential";
    }): Promise<readonly TriggerBulkResult[]>;
    install(input: {
      yaml: string;
      credentialId: string;
      credentialKind: "apiKey" | "cliCredential";
    }): Promise<{ triggerId: string; name: string; revisionId: string; version: number }>;
  };
  configurationForProject(projectId: string): {
    getActive(): Promise<StoredProjectConfiguration | undefined>;
    getRevision?(revisionId: string): Promise<StoredProjectConfiguration | undefined>;
    validateBundle(
      files: readonly HubBundleFile[],
    ): Promise<{ valid: true } | { valid: false; validationErrors: unknown }>;
    insertManualBundleRevision(input: {
      files: readonly HubBundleFile[];
      userId: null;
      sourceEvidence: {
        kind: "api-key" | "cli-credential";
        credentialId: string;
      };
    }): Promise<{ id: string; validationErrors: unknown }>;
    activate(id: string): Promise<{ revision: { id: string; version: number } }>;
  };
  validateBundleForOrganization(
    organizationId: string,
    files: readonly HubBundleFile[],
  ): Promise<{ valid: true } | { valid: false; validationErrors: unknown }>;
  dispatchManualEvent(input: {
    startedByUserId?: string;
    organizationId: string;
    projectId: string;
    source: "manual.run" | "webhook.received";
    boundWebhookTrigger?: BoundWebhookTrigger;
    publicTriggerName?: string;
    deliveryId: string;
    receivedAt: Date;
    payload: unknown;
  }): Promise<{ providerEventReceiptId: string; replayed?: boolean } | void>;
}
