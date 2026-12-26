import { z } from "zod";
import type { OperationScope } from "../auth/operation-auth.js";
import type { StopRunResult } from "../triggers/run-stop.js";
import type {
  DispatchManualRunResult,
  ReceiveWebhookResult,
  InstallConfigurationResult,
  InstallTriggerResult,
  BulkTriggersResult,
  IssueEnrollmentTokenResult,
  ListConfigurationResourcesResult,
  ListSetupResourcesResult,
  ListProjectsResult,
  ListTriggersResult,
  DecideStepResult,
  ResumeTriggerResult,
  PublicOperations,
  ValidateConfigurationResult,
  ValidateTriggerResult,
  ListTriggerRevisionsResult,
} from "../public-operations/types.js";
import {
  DispatchManualRunRequestSchema,
  ManualRunSchema,
  ReceivedWebhookSchema,
  ReceiveWebhookInputSchema,
  ReceiveSignedWebhookInputSchema,
  EnrollmentTokenSchema,
  InstallConfigurationRequestSchema,
  InstalledConfigurationSchema,
  InstalledTriggerSchema,
  ProjectListSchema,
  TriggerListSchema,
  TriggerSummaryListSchema,
  ListTriggersQuerySchema,
  BulkTriggersRequestSchema,
  BulkTriggersResultSchema,
  ConfigurationResourcesSchema,
  SetupResourcesSchema,
  ValidatedConfigurationSchema,
  TriggerYamlRequestSchema,
  ValidatedTriggerSchema,
  RerunRunInputSchema,
  RerunRunSchema,
  StartedTriggerTestSchema,
  StartTriggerTestInputSchema,
  StartTriggerTestRequestSchema,
  TriggerTestEventsSchema,
  RunStopPathSchema,
  RunStepPathSchema,
  DecideStepRequestSchema,
  DecidedStepSchema,
  ResumedTriggerSchema,
  TriggerNamePathSchema,
  StoppedRunSchema,
  GetRunQuerySchema,
  ListRunsQuerySchema,
  RunListSchema,
  RunDetailSchema,
  TriggerRevisionsQuerySchema,
  TriggerRevisionListSchema,
} from "./contracts.js";
import type { ListRunsResult, ReadRunResult } from "../public-operations/runs.js";
import type { RerunResult } from "../reruns/rerun.js";
import type { TestEventList, TestResult } from "../test-runs/service.js";

export type PublicOperationId =
  | "listTriggers"
  | "validateTrigger"
  | "installTrigger"
  | "bulkTriggers"
  | "resumeTrigger"
  | "listTriggerRevisions"
  | "listProjects"
  | "listConfigurationResources"
  | "listSetupResources"
  | "validateConfiguration"
  | "installConfiguration"
  | "dispatchManualRun"
  | "stopRun"
  | "decideStep"
  | "rerunRun"
  | "listTriggerTestEvents"
  | "startTriggerTest"
  | "listRuns"
  | "getRun"
  | "receiveWebhook"
  | "receiveSignedWebhook"
  | "issueEnrollmentToken";

export interface PublicOperationDefinition {
  id: PublicOperationId;
  method: "get" | "post";
  path: string;
  scope: OperationScope;
  pathSchema?: typeof RunStopPathSchema | typeof RunStepPathSchema | typeof TriggerNamePathSchema;
  querySchema?:
    | typeof GetRunQuerySchema
    | typeof ListRunsQuerySchema
    | typeof ListTriggersQuerySchema
    | typeof TriggerRevisionsQuerySchema;
  requestSchema?:
    | typeof InstallConfigurationRequestSchema
    | typeof DispatchManualRunRequestSchema
    | typeof TriggerYamlRequestSchema
    | typeof DecideStepRequestSchema
    | typeof StartTriggerTestRequestSchema
    | typeof BulkTriggersRequestSchema;
  successSchema:
    | z.ZodUnion<[typeof TriggerListSchema, typeof TriggerSummaryListSchema]>
    | typeof DecidedStepSchema
    | typeof BulkTriggersResultSchema
    | typeof InstalledTriggerSchema
    | typeof ValidatedTriggerSchema
    | typeof InstalledConfigurationSchema
    | typeof ValidatedConfigurationSchema
    | typeof ProjectListSchema
    | typeof TriggerListSchema
    | typeof ConfigurationResourcesSchema
    | typeof SetupResourcesSchema
    | typeof ManualRunSchema
    | typeof EnrollmentTokenSchema
    | typeof ReceivedWebhookSchema
    | typeof StoppedRunSchema
    | typeof RerunRunSchema
    | typeof ResumedTriggerSchema
    | typeof TriggerRevisionListSchema
    | typeof RunListSchema
    | typeof RunDetailSchema
    | typeof StartedTriggerTestSchema
    | typeof TriggerTestEventsSchema;
  successStatus: 200 | 201 | 202;
  webhook?: "bearer" | "signature";
  resultMapping:
    | "trigger-validation"
    | "triggers"
    | "trigger-bulk"
    | "trigger-installation"
    | "projects"
    | "configuration-resources"
    | "setup-resources"
    | "validation"
    | "configuration"
    | "manual-run"
    | "run-stop"
    | "step-decision"
    | "trigger-resume"
    | "trigger-revisions"
    | "run-rerun"
    | "trigger-test-events"
    | "trigger-test"
    | "run-list"
    | "run-detail"
    | "webhook"
    | "enrollment-token";
  summary: string;
  description: string;
  tag: "Triggers" | "Projects" | "Configurations" | "Runs" | "Daemons" | "Webhooks";
  responses: Readonly<Record<number, string>>;
  invoke(
    operations: PublicOperations,
    authorization: Parameters<PublicOperations["issueEnrollmentToken"]>[0],
    input: unknown,
  ): Promise<
    | ListProjectsResult
    | ListTriggersResult
    | BulkTriggersResult
    | ValidateTriggerResult
    | InstallTriggerResult
    | ListConfigurationResourcesResult
    | ListSetupResourcesResult
    | ValidateConfigurationResult
    | InstallConfigurationResult
    | DispatchManualRunResult
    | ReceiveWebhookResult
    | TestEventList
    | TestResult
    | IssueEnrollmentTokenResult
    | StopRunResult
    | DecideStepResult
    | ResumeTriggerResult
    | ListTriggerRevisionsResult
    | ListRunsResult
    | RerunResult
    | ReadRunResult
    | { status: "infrastructure_unavailable" }
  >;
}

export const publicOperationManifest: readonly PublicOperationDefinition[] = [
  {
    id: "listTriggers",
    method: "get",
    path: "/api/v1/triggers",
    scope: "configuration:validate",
    querySchema: ListTriggersQuerySchema,
    successSchema: z.union([TriggerListSchema, TriggerSummaryListSchema]),
    successStatus: 200,
    resultMapping: "triggers",
    summary: "List triggers",
    description:
      "Lists active organization triggers with their deployable YAML documents. `view=summary` leaves the YAML out and adds each trigger's event and, for a credential with runs:read, its last run.",
    tag: "Triggers",
    responses: {
      200: "The organization's active trigger documents.",
      400: "A query parameter is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.listTriggers(authorization, ListTriggersQuerySchema.parse(input ?? {})),
  },
  {
    id: "validateTrigger",
    method: "post",
    path: "/api/v1/triggers/validate",
    scope: "configuration:validate",
    requestSchema: TriggerYamlRequestSchema,
    successSchema: ValidatedTriggerSchema,
    successStatus: 200,
    resultMapping: "trigger-validation",
    summary: "Validate one trigger",
    description: "Validates one self-contained trigger against organization resources.",
    tag: "Triggers",
    responses: {
      200: "The trigger is valid.",
      400: "The JSON request is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      422: "The trigger YAML or referenced organization resource is invalid.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.validateTrigger(authorization, TriggerYamlRequestSchema.parse(input)),
  },
  {
    id: "installTrigger",
    method: "post",
    path: "/api/v1/triggers/install",
    scope: "configuration:install",
    requestSchema: TriggerYamlRequestSchema,
    successSchema: InstalledTriggerSchema,
    successStatus: 201,
    resultMapping: "trigger-installation",
    summary: "Install one trigger",
    description: "Creates or replaces an organization trigger by its YAML name.",
    tag: "Triggers",
    responses: {
      201: "The trigger revision is active.",
      400: "The JSON request is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      422: "The trigger YAML or referenced organization resource is invalid.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.installTrigger(authorization, TriggerYamlRequestSchema.parse(input)),
  },
  {
    id: "bulkTriggers",
    method: "post",
    path: "/api/v1/triggers/bulk",
    scope: "configuration:install",
    requestSchema: BulkTriggersRequestSchema,
    successSchema: BulkTriggersResultSchema,
    successStatus: 200,
    resultMapping: "trigger-bulk",
    summary: "Turn on, turn off or delete triggers",
    description:
      "Acts on up to 100 triggers by name and reports each one, so a trigger that cannot change does not stop the rest. Turning on or off saves a new revision with only `enabled` changed. Deleting cannot be undone, keeps past runs, and requires a CLI login; an API key gets 403.",
    tag: "Triggers",
    responses: {
      200: "One result per name: done, unchanged, not_found or failed.",
      400: "The JSON request is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The credential lacks configuration:install, or an API key asked to delete.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.bulkTriggers?.(authorization, BulkTriggersRequestSchema.parse(input)) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "resumeTrigger",
    method: "post",
    path: "/api/v1/triggers/{name}/resume",
    pathSchema: TriggerNamePathSchema,
    scope: "configuration:install",
    successSchema: ResumedTriggerSchema,
    successStatus: 200,
    resultMapping: "trigger-resume",
    summary: "Resume a paused trigger",
    description:
      "Ends the pause `limits.consecutive_failures` put on a trigger. `resumed` is false when it was not paused.",
    tag: "Triggers",
    responses: {
      200: "The trigger is not paused.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      404: "The organization has no trigger of that name.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.resumeTrigger?.(authorization, TriggerNamePathSchema.parse(input).name) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "listTriggerRevisions",
    method: "get",
    path: "/api/v1/triggers/{name}/revisions",
    pathSchema: TriggerNamePathSchema,
    querySchema: TriggerRevisionsQuerySchema,
    scope: "configuration:validate",
    successSchema: TriggerRevisionListSchema,
    successStatus: 200,
    resultMapping: "trigger-revisions",
    summary: "List a trigger's saved versions",
    description:
      "Every saved version of one trigger, newest first, with its YAML. To restore one, install its YAML again; `enabled` in it decides whether the trigger is then on.",
    tag: "Triggers",
    responses: {
      200: "One page of versions.",
      400: "A query parameter is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      404: "The organization has no trigger of that name.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) => {
      const { name, ...query } = TriggerNamePathSchema.extend(
        TriggerRevisionsQuerySchema.shape,
      ).parse(input);
      return (
        operations.listTriggerRevisions?.(authorization, name, query) ??
        Promise.resolve({ status: "infrastructure_unavailable" })
      );
    },
  },
  {
    id: "listProjects",
    method: "get",
    path: "/api/v1/projects",
    scope: "projects:read",
    successSchema: ProjectListSchema,
    successStatus: 200,
    resultMapping: "projects",
    summary: "List projects",
    description: "Lists active projects in the authenticated organization.",
    tag: "Projects",
    responses: {
      200: "The organization's active projects.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks projects:read.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listProjects(authorization),
  },
  {
    id: "listConfigurationResources",
    method: "get",
    path: "/api/v1/configuration-resources",
    scope: "configuration:validate",
    successSchema: ConfigurationResourcesSchema,
    successStatus: 200,
    resultMapping: "configuration-resources",
    summary: "List configuration resources",
    description:
      "Lists organization daemon and provider slugs that configuration validation resolves.",
    tag: "Configurations",
    responses: {
      200: "The organization's configuration resources.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listConfigurationResources(authorization),
  },
  {
    id: "listSetupResources",
    method: "get",
    path: "/api/v1/setup-resources",
    scope: "configuration:validate",
    successSchema: SetupResourcesSchema,
    successStatus: 200,
    resultMapping: "setup-resources",
    summary: "List setup resources",
    description:
      "Lists provider-native identifiers and labels needed to author starter workflow filters.",
    tag: "Configurations",
    responses: {
      200: "The organization's setup resources.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listSetupResources(authorization),
  },
  {
    id: "validateConfiguration",
    method: "post",
    path: "/api/v1/configurations/validate",
    scope: "configuration:validate",
    requestSchema: InstallConfigurationRequestSchema,
    successSchema: ValidatedConfigurationSchema,
    successStatus: 200,
    resultMapping: "validation",
    summary: "Validate configuration",
    description:
      "Resolves the deployment project and validates the same YAML, prompt-partial bundle, daemon, and provider resources as installation without creating a project, recording a revision, or changing active configuration.",
    tag: "Configurations",
    responses: {
      200: "The configuration is valid for the project.",
      400: "The JSON request is malformed or has invalid fields.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      404: "The project does not exist in the credential's organization.",
      422: "The YAML, supplied prompt partial bundle, or Hub configuration is invalid.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.validateConfiguration(
        authorization,
        InstallConfigurationRequestSchema.parse(input),
      ),
  },
  {
    id: "installConfiguration",
    method: "post",
    path: "/api/v1/configurations/install",
    scope: "configuration:install",
    requestSchema: InstallConfigurationRequestSchema,
    successSchema: InstalledConfigurationSchema,
    successStatus: 201,
    resultMapping: "configuration",
    summary: "Install and activate configuration",
    description:
      "Resolves or creates the deployment project, validates the complete canonical Hub bundle, records a configuration revision, and atomically activates it.",
    tag: "Configurations",
    responses: {
      201: "The new configuration revision is active.",
      400: "The JSON request is malformed or has invalid fields.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      404: "The project does not exist in the credential's organization.",
      422: "The YAML, supplied prompt partial bundle, or Hub configuration is invalid.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.installConfiguration(
        authorization,
        InstallConfigurationRequestSchema.parse(input),
      ),
  },
  {
    id: "dispatchManualRun",
    method: "post",
    path: "/api/v1/manual-runs",
    scope: "runs:dispatch",
    requestSchema: DispatchManualRunRequestSchema,
    successSchema: ManualRunSchema,
    successStatus: 200,
    resultMapping: "manual-run",
    summary: "Dispatch a manual run",
    description:
      "Uses deliveryKey as caller-supplied request identity in the existing durable manual-event path.",
    tag: "Runs",
    responses: {
      200: "The durable manual event resolved to a run, or to `skipped` when the trigger was busy.",
      400: "The JSON request or trigger input is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch, its actor is forbidden, or a script trigger requires a bound actor.",
      404: "The project, configuration, or manual trigger does not exist.",
      409: "The existing manual event path could not resolve a run.",
      413: "The raw request body exceeds the configured webhook byte limit.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.dispatchManualRun(authorization, DispatchManualRunRequestSchema.parse(input)),
  },
  {
    id: "receiveWebhook",
    method: "post",
    path: "/api/v1/hooks/{trigger}",
    scope: "events:send",
    webhook: "bearer",
    successSchema: ReceivedWebhookSchema,
    successStatus: 202,
    resultMapping: "webhook",
    summary: "Receive a webhook",
    description:
      "Accepts a UTF-8 JSON object or text prompt for one enabled manual.run trigger. Requires an active API key whose bound actor and trigger restriction allow delivery. Idempotency keys deduplicate without expiry. Raw bodies are capped by server configuration (256 KiB by default).",
    tag: "Webhooks",
    responses: {
      200: "A duplicate delivery, including a previously filtered or skipped one.",
      202: "A new delivery was dispatched, filtered, or skipped because the trigger was busy.",
      400: "invalid_json or invalid_request: malformed JSON, invalid UTF-8, empty text, or invalid idempotency key.",
      401: "unauthorized: the bearer API key is missing, invalid, revoked, or expired.",
      403: "insufficient_scope or key_actor_required: the credential lacks events:send or a bound actor.",
      404: "trigger_not_found: the trigger is missing, disabled, or unavailable to the key or its actor.",
      405: "method_not_allowed: use POST.",
      409: "dispatch_conflict: retry with the same idempotency key.",
      413: "payload_too_large: the raw body or prompt exceeds its byte limit.",
      415: "unsupported_media_type: use application/json or text/plain with UTF-8.",
      422: "invalid_body or invalid_input: invalid structure or declared trigger inputs.",
      429: "rate_limited or trigger_busy: retry after the indicated delay.",
      500: "internal_error: the operation failed unexpectedly.",
      503: "authentication_unavailable or infrastructure_unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.receiveWebhook(authorization, ReceiveWebhookInputSchema.parse(input)),
  },
  {
    id: "receiveSignedWebhook",
    method: "post",
    path: "/api/v1/hooks/{trigger}/signers/{keyId}",
    scope: "events:send",
    webhook: "signature",
    successSchema: ReceivedWebhookSchema,
    successStatus: 202,
    resultMapping: "webhook",
    summary: "Receive a signed webhook",
    description:
      "Requires an enabled signing key bound to one manual.run trigger. The key's profile decides how the identity-encoded UTF-8 JSON body is authenticated: GitHub SHA-256, a hex HMAC-SHA256 in a chosen header, a shared token in a chosen header, Stripe or Standard Webhooks. Stripe and Standard Webhooks timestamps must be within 5 minutes of Hub's clock. The key id is public. A Standard Webhooks delivery deduplicates permanently on its webhook-id; every other delivery deduplicates on its exact body.",
    tag: "Webhooks",
    responses: {
      200: "A duplicate delivery with the original run identity or original filtered or skipped result.",
      202: "A new delivery was dispatched, filtered, or skipped because the trigger was busy.",
      400: "invalid_json or invalid_request: malformed JSON, invalid UTF-8, or on a GitHub SHA-256 key an idempotency key that differs from the body digest.",
      401: "unauthorized: the signature is missing, invalid or out of date, the signing key is unavailable, or the feature is disabled.",
      404: "trigger_not_found: no allowed, enabled manual trigger matches the immutable binding.",
      405: "method_not_allowed: use POST.",
      409: "dispatch_conflict: retry with the exact same body and valid signature.",
      413: "payload_too_large: the raw body or prompt exceeds its byte limit.",
      415: "unsupported_media_type: use identity-encoded application/json with UTF-8.",
      422: "invalid_body or invalid_input: invalid structure or declared trigger inputs.",
      429: "rate_limited or trigger_busy: retry after the indicated delay.",
      500: "internal_error: the operation failed unexpectedly.",
      503: "authentication_unavailable or infrastructure_unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.receiveWebhook(authorization, ReceiveSignedWebhookInputSchema.parse(input)),
  },
  {
    id: "stopRun",
    method: "post",
    path: "/api/v1/runs/{id}/stop",
    pathSchema: RunStopPathSchema,
    scope: "runs:stop",
    successSchema: StoppedRunSchema,
    successStatus: 200,
    resultMapping: "run-stop",
    summary: "Stop a run",
    description:
      "Requires an organization CLI login. A run's starter or an organization admin can cancel a run. Hub records cancellation immediately and requests cleanup for active work. An acknowledged agent interrupt can fail other runs with work attached to that agent. A request known to be unsent can wait for reconnect. Hub sends at most one cancel frame per attempt. Repeated requests return the current run and cleanup states. A new attempt on a canceled run requires confirmation in Activity.",
    tag: "Runs",
    responses: {
      200: "The current run status and cleanup state.",
      400: "The run ID is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The credential or user cannot stop this run.",
      404: "The run does not exist in this organization.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.stopRun?.(authorization, RunStopPathSchema.parse(input).id) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "decideStep",
    method: "post",
    path: "/api/v1/runs/{runId}/steps/{stepId}/decision",
    pathSchema: RunStepPathSchema,
    requestSchema: DecideStepRequestSchema,
    scope: "runs:dispatch",
    successSchema: DecidedStepSchema,
    successStatus: 200,
    resultMapping: "step-decision",
    summary: "Answer a waiting approval",
    description:
      "Approves or rejects a wait step that is waiting for approval. A rejection fails the run. The first answer wins. A CLI login may answer for a run its user started, or any run for an owner or admin. An API key limited to triggers may answer only for their runs.",
    tag: "Runs",
    responses: {
      200: "The step's status after the answer.",
      400: "The run ID or the body is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The credential or user cannot answer for this run.",
      404: "The run or the step is not visible to this credential.",
      409: "The step is not waiting for an approval.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) => {
      const parsed = RunStepPathSchema.and(DecideStepRequestSchema.loose()).parse(input);
      return (
        operations.decideStep?.(authorization, {
          runId: parsed.runId,
          stepId: parsed.stepId,
          decision: parsed.decision,
        }) ?? Promise.resolve({ status: "infrastructure_unavailable" })
      );
    },
  },
  {
    id: "rerunRun",
    method: "post",
    path: "/api/v1/runs/{id}/rerun",
    pathSchema: RunStopPathSchema,
    scope: "runs:dispatch",
    successSchema: RerunRunSchema,
    successStatus: 202,
    resultMapping: "run-rerun",
    summary: "Run a past run again",
    description:
      "Starts a new run from a finished run's stored event, against the same trigger as it is now. Filters are not evaluated again. Replies go to the original conversation. Send an Idempotency-Key header of 1 to 200 printable ASCII characters to make a retry return the same run.",
    tag: "Runs",
    responses: {
      202: "The new run.",
      400: "The run ID or Idempotency-Key is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch.",
      404: "No run with that ID is readable by this credential.",
      409: "The run cannot run again: run_active, run_rejected, payload_expired, trigger_missing, trigger_disabled, inputs_changed, or not_allowed.",
      429: "rate_limited: retry after the indicated delay.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.rerunRun?.(authorization, RerunRunInputSchema.parse(input)) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "listTriggerTestEvents",
    method: "get",
    path: "/api/v1/triggers/{name}/test-events",
    pathSchema: TriggerNamePathSchema,
    scope: "runs:dispatch",
    successSchema: TriggerTestEventsSchema,
    successStatus: 200,
    resultMapping: "trigger-test-events",
    summary: "List events to test a trigger with",
    description:
      "Lists the newest stored events of the trigger's event types, up to 20, and says which the trigger's filters would drop.",
    tag: "Triggers",
    responses: {
      200: "The events.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch.",
      404: "No trigger with that name is readable by this credential.",
      409: "The trigger cannot be tested: trigger_missing, manual_trigger, or not_allowed.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.listTriggerTestEvents?.(authorization, TriggerNamePathSchema.parse(input)) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "startTriggerTest",
    method: "post",
    path: "/api/v1/triggers/{name}/tests",
    pathSchema: TriggerNamePathSchema,
    scope: "runs:dispatch",
    requestSchema: StartTriggerTestRequestSchema,
    successSchema: StartedTriggerTestSchema,
    successStatus: 202,
    resultMapping: "trigger-test",
    summary: "Test a trigger with a stored event",
    description:
      "Starts a run from a stored event, whether the trigger is on or off and whatever its filters say. The agent runs for real. Hub's own replies and reactions are recorded and not sent unless post_replies is true. Send an Idempotency-Key header of 1 to 200 printable ASCII characters to make a retry return the same run.",
    tag: "Triggers",
    responses: {
      202: "The new run.",
      400: "The body or Idempotency-Key is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch.",
      404: "No trigger with that name is readable by this credential.",
      409: "The test cannot start: payload_expired, event_type_mismatch, event_unreadable, trigger_missing, manual_trigger, or not_allowed.",
      429: "rate_limited: retry after the indicated delay.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.startTriggerTest?.(authorization, StartTriggerTestInputSchema.parse(input)) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "listRuns",
    method: "get",
    path: "/api/v1/runs",
    querySchema: ListRunsQuerySchema,
    scope: "runs:read",
    successSchema: RunListSchema,
    successStatus: 200,
    resultMapping: "run-list",
    summary: "List runs",
    description:
      "Lists the organization's runs newest first. Pass nextCursor back as cursor, with the same filters, to read older runs. A key restricted to some triggers sees only their runs.",
    tag: "Runs",
    responses: {
      200: "One page of runs.",
      400: "A query parameter or the cursor is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:read.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.listRuns?.(authorization, ListRunsQuerySchema.parse(input)) ??
      Promise.resolve({ status: "infrastructure_unavailable" }),
  },
  {
    id: "getRun",
    method: "get",
    path: "/api/v1/runs/{id}",
    pathSchema: RunStopPathSchema,
    querySchema: GetRunQuerySchema,
    scope: "runs:read",
    successSchema: RunDetailSchema,
    successStatus: 200,
    resultMapping: "run-detail",
    summary: "Read a run",
    description:
      "Returns one run with its steps and their outputs. Prompt and outputs are null once retention has removed them.",
    tag: "Runs",
    responses: {
      200: "The run.",
      400: "The run ID is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:read.",
      404: "No run with that ID is readable by this credential.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) => {
      const { id, history } = RunStopPathSchema.extend(GetRunQuerySchema.shape).parse(input);
      return (
        operations.getRun?.(authorization, id, { history: history === "true" }) ??
        Promise.resolve({ status: "infrastructure_unavailable" })
      );
    },
  },
  {
    id: "issueEnrollmentToken",
    method: "post",
    path: "/api/v1/daemons/enrollment-tokens",
    scope: "daemons:enroll",
    successSchema: EnrollmentTokenSchema,
    successStatus: 201,
    resultMapping: "enrollment-token",
    summary: "Issue a daemon enrollment token",
    description: "Returns a short-lived, single-use token for enrolling one daemon.",
    tag: "Daemons",
    responses: {
      201: "A short-lived enrollment token was issued.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks daemons:enroll.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.issueEnrollmentToken(authorization),
  },
];

/** The path's `{name}` values when it fits the operation's template, one segment each. */
export function operationPathMatch(
  definition: PublicOperationDefinition,
  pathname: string,
): Record<string, string> | undefined {
  if (definition.pathSchema === undefined) return definition.path === pathname ? {} : undefined;
  const template = definition.path.split("/");
  const segments = pathname.split("/");
  if (template.length !== segments.length) return undefined;
  const values: Record<string, string> = {};
  for (const [index, part] of template.entries()) {
    const segment = segments[index] ?? "";
    if (part.startsWith("{")) {
      if (segment === "") return undefined;
      values[part.slice(1, -1)] = segment;
    } else if (part !== segment) return undefined;
  }
  return values;
}

export function publicOperation(id: PublicOperationId): PublicOperationDefinition {
  const definition = publicOperationManifest.find((candidate) => candidate.id === id);
  if (definition === undefined) throw new Error(`unknown public operation: ${id}`);
  return definition;
}
