import { stopCleanupStates } from "../triggers/run-stop.js";
import { TRIGGER_BULK_ACTIONS, TRIGGER_BULK_LIMIT } from "../triggers/bulk-contract.js";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import {
  MAX_PROMPT_PARTIAL_CONTENT_BYTES,
  MAX_PROMPT_PARTIAL_COUNT,
  MAX_PROMPT_PARTIAL_PATH_LENGTH,
} from "../config/prompt-partials.js";

extendZodWithOpenApi(z);

const FieldIssueSchema = z
  .object({
    path: z.array(z.union([z.string(), z.number().int()])),
    message: z.string(),
  })
  .strict()
  .openapi("FieldIssue", {
    example: { path: ["projectSlug"], message: "Required" },
  });

export const TriggerYamlRequestSchema = z
  .object({ yaml: z.string().min(1).max(1_000_000) })
  .strict()
  .openapi("TriggerYamlRequest", {
    description: "One self-contained Paseo trigger YAML document.",
  });

export const ValidatedTriggerSchema = z
  .object({ name: z.string(), valid: z.literal(true) })
  .strict()
  .openapi("ValidatedTrigger");

export const InstalledTriggerSchema = z
  .object({
    triggerId: z.uuid(),
    name: z.string(),
    revisionId: z.uuid(),
    version: z.number().int().positive(),
    active: z.literal(true),
  })
  .strict()
  .openapi("InstalledTrigger");

export const StartCliAuthorizationRequestSchema = z
  .object({})
  .strict()
  .openapi("StartCliAuthorizationRequest");

export const CliAuthorizationSchema = z
  .object({
    deviceCode: z.string(),
    userCode: z.string(),
    verificationUri: z.url(),
    verificationUriComplete: z.url(),
    expiresAt: z.iso.datetime({ offset: true }),
    interval: z.number().int().positive(),
  })
  .strict()
  .openapi("CliAuthorization");

export const PollCliAuthorizationRequestSchema = z
  .object({ deviceCode: z.string().min(32).max(200) })
  .strict()
  .openapi("PollCliAuthorizationRequest");

export const CliAuthorizationPollSchema = z
  .discriminatedUnion("status", [
    z
      .object({
        status: z.literal("authorized"),
        interval: z.number().int().positive(),
        credential: z.string().min(1),
        organizationId: z.string().min(1),
      })
      .strict(),
    z
      .object({
        status: z.enum(["pending", "slow_down", "denied", "expired", "disclosed"]),
        interval: z.number().int().positive(),
      })
      .strict(),
  ])
  .openapi("CliAuthorizationPoll");

export const ProblemSchema = z
  .object({
    type: z.url(),
    title: z.string(),
    status: z.number().int().min(400).max(599),
    detail: z.string(),
    code: z.string(),
    requestId: z.string(),
    issues: z.array(FieldIssueSchema).optional(),
  })
  .strict()
  .openapi("Problem", {
    example: {
      type: "https://paseo.sh/problems/invalid-request",
      title: "Invalid request",
      status: 400,
      detail: "The request body contains invalid fields.",
      code: "invalid_request",
      requestId: "5e967c44-fc22-4f6d-8fc5-1bbff33121af",
      issues: [{ path: ["projectSlug"], message: "Required" }],
    },
  });

const ConfigurationFileSchema = z
  .object({
    path: z.string().min(1).max(MAX_PROMPT_PARTIAL_PATH_LENGTH),
    content: z.string().max(MAX_PROMPT_PARTIAL_CONTENT_BYTES),
  })
  .strict()
  .openapi("ConfigurationFile", {
    description: "One UTF-8 file in the canonical .paseo Hub bundle.",
    example: { path: ".paseo/hub.yml", content: "environments: {}\nagents: {}\n" },
  });

export const InstallConfigurationRequestSchema = z
  .object({
    projectSlug: z.string().trim().min(1).max(100).optional(),
    files: z.array(ConfigurationFileSchema).min(1).max(MAX_PROMPT_PARTIAL_COUNT),
  })
  .strict()
  .openapi("InstallConfigurationRequest", {
    description:
      "Install the complete canonical bundle: .paseo/hub.yml, direct-child .paseo/workflows/*.yml files, and referenced .paseo/workflows/partials/*.md files.",
    example: {
      projectSlug: "payments",
      files: [
        {
          path: ".paseo/hub.yml",
          content: [
            "name: payments",
            "environments:",
            "  runner:",
            "    kind: daemon",
            "    daemon: build-server",
            "    cwd: /workspace",
            "agents:",
            "  default:",
            "    provider: test",
          ].join("\n"),
        },
        {
          path: ".paseo/workflows/deploy.yml",
          content: [
            "name: deploy",
            "on: manual.run",
            "max_runtime: 1h",
            "steps:",
            "  - id: deploy",
            "    environment: runner",
            "    max_runtime: 30m",
            "    idle_timeout: 5m",
            "    agent: default",
            "    prompt:",
            "      - include: partials/safety.md",
          ].join("\n"),
        },
        {
          path: ".paseo/workflows/partials/safety.md",
          content: "Follow the safety checklist.",
        },
      ],
    },
  });

export const InstalledConfigurationSchema = z
  .object({
    projectSlug: z.string(),
    versionId: z.uuid(),
    version: z.number().int().positive(),
    active: z.literal(true),
  })
  .strict()
  .openapi("InstalledConfiguration", {
    example: {
      projectSlug: "payments",
      versionId: "84af3583-23ff-4fcc-9838-ed3262499be2",
      version: 4,
      active: true,
    },
  });

export const ValidatedConfigurationSchema = z
  .object({
    projectSlug: z.string(),
    valid: z.literal(true),
    wouldCreateProject: z.literal(true).optional(),
  })
  .strict()
  .openapi("ValidatedConfiguration", {
    example: { projectSlug: "payments", valid: true, wouldCreateProject: true },
  });

const ProjectSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
  })
  .strict()
  .openapi("Project");

export const ProjectListSchema = z
  .object({ projects: z.array(ProjectSchema) })
  .strict()
  .openapi("ProjectList", {
    example: {
      projects: [
        {
          id: "84af3583-23ff-4fcc-9838-ed3262499be2",
          name: "Payments",
          slug: "payments",
        },
      ],
    },
  });

const TriggerExportSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    enabled: z.boolean(),
    format: z.enum(["single_run", "legacy_multistep"]),
    yaml: z.string(),
  })
  .strict()
  .openapi("TriggerExport");

export const TriggerListSchema = z
  .object({ triggers: z.array(TriggerExportSchema) })
  .strict()
  .openapi("TriggerList");

const TriggerSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    enabled: z.boolean(),
    format: z.enum(["single_run", "legacy_multistep"]),
    event: z.string().nullable().describe("The first event the trigger declares under `on`."),
    lastRun: z
      .object({ id: z.uuid(), status: z.string(), createdAt: z.iso.datetime({ offset: true }) })
      .strict()
      .nullable(),
    lastRunNote: z
      .string()
      .nullable()
      .describe("Why lastRun is null: never run, or the credential lacks runs:read."),
  })
  .strict()
  .openapi("TriggerSummary");

export const TriggerSummaryListSchema = z
  .object({ triggers: z.array(TriggerSummarySchema) })
  .strict()
  .openapi("TriggerSummaryList");

export const ListTriggersQuerySchema = z
  .object({
    view: z
      .enum(["full", "summary"])
      .optional()
      .describe("`summary` leaves out the YAML. The HTTP API returns `full` when this is omitted."),
    name: z.string().optional().describe("Return only the trigger with this name."),
  })
  .strict();

export const BulkTriggersRequestSchema = z
  .object({
    action: z.enum(TRIGGER_BULK_ACTIONS),
    names: z.array(z.string().min(1).max(200)).min(1).max(TRIGGER_BULK_LIMIT),
  })
  .strict()
  .openapi("BulkTriggersRequest");

export const BulkTriggersResultSchema = z
  .object({
    action: z.enum(TRIGGER_BULK_ACTIONS),
    results: z.array(
      z
        .object({
          id: z.uuid().nullable(),
          name: z.string(),
          status: z.enum(["done", "unchanged", "not_found", "failed"]),
          message: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .openapi("BulkTriggersResult");

export const ConfigurationResourcesSchema = z
  .object({
    daemons: z.array(z.object({ id: z.uuid(), slug: z.string() }).strict()),
    github: z.array(
      z
        .object({
          slug: z.string(),
          accountLogin: z.string(),
          accountType: z.string(),
          repositories: z.array(z.string()),
        })
        .strict(),
    ),
    discord: z.array(z.object({ slug: z.string(), guildName: z.string() }).strict()),
    slack: z.array(z.object({ slug: z.string(), teamName: z.string() }).strict()),
    linear: z.array(z.object({ slug: z.string(), organizationName: z.string() }).strict()),
  })
  .strict()
  .openapi("ConfigurationResources");

export const SetupResourcesSchema = z
  .object({
    github: z.array(
      z
        .object({
          slug: z.string(),
          accountLogin: z.string(),
          accountType: z.string(),
          repositories: z.array(z.string()),
        })
        .strict(),
    ),
    discord: z.array(z.object({ guildId: z.string(), guildName: z.string() }).strict()),
    slack: z.array(z.object({ teamId: z.string(), teamName: z.string() }).strict()),
  })
  .strict()
  .openapi("SetupResources");

export const DispatchManualRunRequestSchema = z
  .object({
    projectSlug: z.string().trim().min(1).max(100),
    expectedVersionId: z.uuid().optional(),
    trigger: z.string().trim().min(1).max(200),
    actor: z.string().trim().min(1).max(200).optional(),
    deliveryKey: z.string().trim().min(1).max(200),
    input: z.unknown(),
  })
  .strict()
  .openapi("DispatchManualRunRequest", {
    example: {
      projectSlug: "payments",
      trigger: "deploy",
      actor: "automation",
      deliveryKey: "deploy-2026-08-06",
      input: { environment: "production" },
    },
  });

export const DispatchedManualRunSchema = z
  .object({
    deliveryKey: z.string(),
    providerEventReceiptId: z.uuid(),
    triggerRunId: z.uuid(),
    configuredTriggerName: z.string(),
    workflowStatus: z.enum(["running", "succeeded", "failed", "timed_out", "canceled"]),
  })
  .strict()
  .openapi("DispatchedManualRun", {
    example: {
      deliveryKey: "deploy-2026-08-06",
      providerEventReceiptId: "845e9d26-7977-45e1-bc69-d80a7b55a9cc",
      triggerRunId: "f83dc934-02a0-4849-8de7-699110be24ed",
      configuredTriggerName: "deploy",
      workflowStatus: "running",
    },
  });

export const SkippedDispatchSchema = z
  .object({
    status: z.literal("skipped"),
    reason: z.string().openapi({ description: "Why nothing was started." }),
    deliveryKey: z.string(),
    providerEventReceiptId: z.uuid(),
    triggerRunId: z.uuid().openapi({ description: "The record of the skip. No agent ran." }),
    configuredTriggerName: z.string(),
  })
  .strict()
  .openapi("SkippedDispatch", {
    example: {
      status: "skipped",
      reason: "Skipped: deploy is busy",
      deliveryKey: "deploy-2026-08-06",
      providerEventReceiptId: "845e9d26-7977-45e1-bc69-d80a7b55a9cc",
      triggerRunId: "f83dc934-02a0-4849-8de7-699110be24ed",
      configuredTriggerName: "deploy",
    },
  });

export const ManualRunSchema = z
  .union([DispatchedManualRunSchema, SkippedDispatchSchema])
  .openapi("ManualRun");

export const WebhookPathSchema = z
  .object({ trigger: z.string().regex(/^[a-z][a-z0-9_-]*$/u) })
  .strict()
  .openapi("WebhookPath", { example: { trigger: "build-finished" } });

export const WebhookHeadersSchema = z
  .object({
    "idempotency-key": z
      .string()
      .min(1)
      .max(200)
      .regex(/^[\x20-\x7e]+$/u)
      .optional(),
    "x-request-id": z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,128}$/u)
      .optional(),
  })
  .strict()
  .openapi("WebhookHeaders", {
    example: { "idempotency-key": "build-43", "x-request-id": "build-43-request" },
  });

export const SignedWebhookPathSchema = WebhookPathSchema.extend({
  keyId: z.uuid().describe("Public id of the trigger's signing key."),
}).openapi("SignedWebhookPath");

export const SignedWebhookHeadersSchema = WebhookHeadersSchema.extend({
  "idempotency-key": z
    .string()
    .optional()
    .describe(
      "Ignored, except on a GitHub SHA-256 key, where it must equal github-sha256: followed by the raw body SHA-256 hex digest.",
    ),
}).openapi("SignedWebhookHeaders");

export const WebhookJsonBodySchema = z
  .object({ message: z.string().optional() })
  .catchall(z.unknown())
  .openapi("WebhookJsonBody", {
    example: { message: "Build finished", status: "failed", failures: 2 },
    description:
      "A JSON object. message is an optional UTF-8 string of at most 64 KiB. Other fields are event data. Maximum depth 20 and 1000 keys per object.",
  });

export const WebhookTextBodySchema = z.string().min(1).openapi("WebhookTextBody", {
  example: "Build finished",
  description: "UTF-8 prompt text, at most 64 KiB.",
});

const webhookInputSchema = z
  .object({
    trigger: WebhookPathSchema.shape.trigger,
    deliveryKey: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[\x20-\x7e]+$/u),
    input: z.string(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ReceiveWebhookInputSchema = webhookInputSchema.transform(({ data, ...input }) =>
  data === undefined ? input : { ...input, data },
);

export const ReceiveSignedWebhookInputSchema = webhookInputSchema
  .extend({
    signature: z
      .object({
        targetTriggerId: z.uuid(),
        digest: z.string().regex(/^[0-9a-f]{64}$/u),
      })
      .strict(),
  })
  .transform(({ data, ...input }) => (data === undefined ? input : { ...input, data }));

export const ReceivedWebhookSchema = z
  .union([
    DispatchedManualRunSchema.extend({ duplicate: z.boolean() }).strict(),
    z.object({ status: z.literal("filtered"), duplicate: z.boolean() }).strict(),
    SkippedDispatchSchema.extend({ duplicate: z.boolean() }).strict(),
  ])
  .openapi("ReceivedWebhook", {
    example: {
      deliveryKey: "build-43",
      providerEventReceiptId: "845e9d26-7977-45e1-bc69-d80a7b55a9cc",
      triggerRunId: "f83dc934-02a0-4849-8de7-699110be24ed",
      configuredTriggerName: "build-finished",
      workflowStatus: "running",
      duplicate: false,
    },
  });

export const EnrollmentTokenSchema = z
  .object({
    token: z.string().min(32),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .openapi("EnrollmentToken", {
    example: {
      token: "one-time-secret-returned-only-once",
      expiresAt: "2026-08-06T18:10:00.000Z",
    },
  });

const RunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "canceled",
  "rejected",
]);
const TimestampSchema = z.iso.datetime({ offset: true });

export const ListRunsQuerySchema = z
  .object({
    trigger: z.string().min(1).max(200).optional().describe("Exact trigger name."),
    status: RunStatusSchema.optional(),
    since: TimestampSchema.optional().describe("Runs created at or after this time."),
    until: TimestampSchema.optional().describe("Runs created before this time."),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(512).optional().describe("nextCursor from the previous page."),
  })
  .strict()
  .openapi("ListRunsQuery");

export const GetRunQuerySchema = z
  .object({
    history: z
      .enum(["true", "false"])
      .optional()
      .describe("`true` also lists the steps of earlier passes of a repeated run."),
  })
  .strict()
  .openapi("GetRunQuery");

const runSummaryShape = {
  id: z.uuid(),
  trigger: z.string(),
  provider: z.string(),
  source: z.string(),
  repo: z.string().nullable(),
  status: RunStatusSchema,
  queued: z
    .boolean()
    .describe("Waiting for the trigger's concurrency limit. The status stays running."),
  createdAt: TimestampSchema,
  completedAt: TimestampSchema.nullable(),
  payloadExpiredAt: TimestampSchema.nullable().describe(
    "When retention removed the run's prompt and outputs.",
  ),
};

export const RunSummarySchema = z.object(runSummaryShape).strict().openapi("RunSummary");

export const RunListSchema = z
  .object({ runs: z.array(RunSummarySchema), nextCursor: z.string().nullable() })
  .strict()
  .openapi("RunList");

const RunStepSchema = z
  .object({
    id: z.string().describe("The step's id in the trigger document."),
    ordinal: z.number().int(),
    iteration: z.number().int().describe("The pass of a repeated range; 1 for every other step."),
    attempt: z.number().int().describe("Which try of the step this is; above 1 only with retry."),
    status: z.enum([
      "pending",
      "running",
      "succeeded",
      "skipped",
      "failed",
      "timed_out",
      "canceled",
    ]),
    startedAt: TimestampSchema.nullable(),
    completedAt: TimestampSchema.nullable(),
    output: z.unknown(),
    outputExpired: z.boolean(),
    failureReason: z.string().nullable(),
    agentReply: z
      .string()
      .nullable()
      .describe("What the agent had said when the step ended. The newest 8,000 characters."),
    usage: z
      .object({
        inputTokens: z.number().nullable(),
        cachedInputTokens: z.number().nullable(),
        outputTokens: z.number().nullable(),
        costUsd: z.number().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .openapi("RunStep");

export const RunDetailSchema = z
  .object({
    ...runSummaryShape,
    prompt: z.string().nullable(),
    failureReason: z.string().nullable(),
    steps: z.array(RunStepSchema),
    costUsd: z.number().nullable().describe("The sum of the costs the steps reported."),
    notes: z.array(z.string()).describe("Why each empty field is empty, as `field: reason`."),
  })
  .strict()
  .openapi("RunDetail");

export const RunStopPathSchema = z.object({ id: z.uuid() });
export const TriggerNamePathSchema = z.object({ name: z.string().min(1) });
export const TriggerRevisionsQuerySchema = z
  .object({
    before: z.coerce
      .number()
      .int()
      .positive()
      .optional()
      .describe("nextBefore from the previous page."),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict()
  .openapi("TriggerRevisionsQuery");
export const TriggerRevisionListSchema = z
  .object({
    revisions: z.array(
      z
        .object({
          version: z.number().int().positive(),
          createdAt: z.iso.datetime(),
          savedBy: z.string().describe("A member's name, or what saved it."),
          current: z.boolean(),
          yaml: z.string(),
        })
        .strict(),
    ),
    nextBefore: z.number().int().positive().nullable(),
  })
  .strict();
export const ResumedTriggerSchema = z.object({ resumed: z.boolean() }).strict();
export const RunStepPathSchema = z.object({
  runId: z.uuid(),
  stepId: z.string().min(1),
});
export const DecideStepRequestSchema = z
  .object({ decision: z.enum(["approved", "rejected"]) })
  .strict();
export const DecidedStepSchema = z.object({ status: z.enum(["succeeded", "failed"]) }).strict();
export const RerunRunInputSchema = z
  .object({ id: z.uuid(), idempotencyKey: z.string().optional() })
  .strict();
export const RerunRunSchema = z
  .object({
    runId: z.uuid(),
    status: z.literal("skipped").optional().openapi({
      description:
        "Present when the trigger was busy, so the new run is a record and no agent ran.",
    }),
    reason: z.string().optional(),
  })
  .strict()
  .openapi("RerunRun");
export const StartTriggerTestRequestSchema = z
  .object({
    receipt_id: z.uuid().optional().openapi({ description: "Omit for a scheduled trigger." }),
    post_replies: z
      .boolean()
      .default(false)
      .openapi({ description: "Post Hub's replies and reactions to the event's source." }),
  })
  .strict()
  .openapi("StartTriggerTestRequest");
export const StartTriggerTestInputSchema = z
  .object({
    name: z.string().min(1),
    receipt_id: z.uuid().optional(),
    post_replies: z.boolean(),
    idempotencyKey: z.string().optional(),
  })
  .strict();
export const StartedTriggerTestSchema = z
  .object({ runId: z.uuid() })
  .strict()
  .openapi("StartedTriggerTest");
export const TriggerTestEventsSchema = z
  .object({
    /** A scheduled trigger lists no events: its test is a tick now. */
    schedule: z.boolean(),
    /** What the run still does even when replies are held. */
    notHeld: z.array(z.string()),
    events: z.array(
      z.object({
        receiptId: z.uuid(),
        source: z.string(),
        receivedAt: z.string(),
        about: z.string(),
        filteredBecause: z.string().optional(),
      }),
    ),
  })
  .strict()
  .openapi("TriggerTestEvents");
export const StoppedRunSchema = z
  .object({
    runId: z.uuid(),
    status: z.enum(["running", "succeeded", "failed", "timed_out", "canceled", "rejected"]),
    cleanupState: z.enum(stopCleanupStates),
    note: z.string().optional(),
  })
  .strict();
