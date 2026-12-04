import { z } from "zod";

export const API_KEY_SCOPES = [
  "projects:read",
  "configuration:validate",
  "configuration:install",
  "runs:dispatch",
  "runs:read",
  "events:send",
  "daemons:enroll",
] as const;

/** Why Hub, not a person, revoked a key. A key a person revokes has no reason. */
export const API_KEY_REVOKED_REASONS = ["creator_lost_manager_access"] as const;

export const apiKeyRevokedReasonSchema = z.enum(API_KEY_REVOKED_REASONS);

export type ApiKeyRevokedReason = (typeof API_KEY_REVOKED_REASONS)[number];

export const apiKeyScopeSchema = z.enum(API_KEY_SCOPES);
export const apiKeyScopesSchema = z.array(apiKeyScopeSchema).min(1).max(API_KEY_SCOPES.length);

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const apiKeyActorSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/u);
const triggerNameSchema = z.string().regex(/^[a-z][a-z0-9_-]*$/u);
export const apiKeyAllowedTriggersSchema = z
  .array(triggerNameSchema)
  .max(50)
  .refine((names) => new Set(names).size === names.length, {
    message: "Allowed trigger names must be unique",
  });

export const apiKeyIdentitySchema = z.object({
  actor: apiKeyActorSchema.nullable().optional(),
  allowedTriggers: apiKeyAllowedTriggersSchema.nullable().optional(),
});

export type ApiKeyIdentityOptions = z.input<typeof apiKeyIdentitySchema>;

export function defaultApiKeyActor(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63);
}

export const webhookSigningAuthenticationSchema = z
  .object({
    mode: z.literal("hmac"),
    profile: z.literal("github_sha256"),
    targetTriggerId: z.uuid(),
  })
  .strict();

export const apiKeyCreateSchema = apiKeyIdentitySchema
  .extend({
    authentication: webhookSigningAuthenticationSchema.optional(),
    name: z.string().trim().min(1).max(100),
    scopes: apiKeyScopesSchema.refine((scopes) => new Set(scopes).size === scopes.length, {
      message: "API key scopes must be unique",
    }),
  })
  .strict()
  .transform((input, context) => {
    const actor = input.actor === undefined ? defaultApiKeyActor(input.name) : input.actor;
    if (
      (actor !== null && !apiKeyActorSchema.safeParse(actor).success) ||
      (actor === null && input.scopes.includes("events:send"))
    ) {
      context.addIssue({
        code: "custom",
        path: ["actor"],
        message: "Provide a valid actor for this API key",
      });
      return z.NEVER;
    }
    if (
      input.authentication !== undefined &&
      (input.scopes.length !== 1 || input.scopes[0] !== "events:send")
    ) {
      context.addIssue({
        code: "custom",
        path: ["scopes"],
        message: "A GitHub signing key requires only the Send events scope",
      });
      return z.NEVER;
    }
    return { ...input, actor, allowedTriggers: input.allowedTriggers ?? null };
  });

export const webhookSigningSummarySchema = webhookSigningAuthenticationSchema.extend({
  currentVersionId: z.uuid().nullable(),
  previousVersionId: z.uuid().nullable(),
  previousAcceptUntil: z.iso.datetime().nullable(),
});

export const apiKeySummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(apiKeyScopeSchema),
  actor: apiKeyActorSchema.nullable(),
  allowedTriggers: apiKeyAllowedTriggersSchema.nullable(),
  authentication: webhookSigningSummarySchema.optional(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revokedReason: apiKeyRevokedReasonSchema.nullable(),
  expiresAt: z.string().nullable(),
});

export const apiKeyCreateResultSchema = z.union([
  z
    .object({
      key: apiKeySummarySchema.extend({
        authentication: webhookSigningSummarySchema,
        allowedTriggers: z.tuple([z.string()]),
      }),
      signingSecret: z.string().min(1),
    })
    .strict(),
  z
    .object({
      key: apiKeySummarySchema.extend({ authentication: z.undefined().optional() }),
      secret: z.string().min(1),
    })
    .strict(),
]);

export const triggerWebhookKeyPath = "/api/auth/paseo/trigger-webhook-keys";
export const rotateTriggerWebhookKeyPath = "/api/auth/paseo/rotate-trigger-webhook-key";
export const revokeTriggerWebhookKeyPath = "/api/auth/paseo/revoke-trigger-webhook-key";

export const triggerWebhookKeyListSchema = z.object({ triggerName: triggerNameSchema }).strict();
export const triggerWebhookKeyCreateSchema = triggerWebhookKeyListSchema.extend({
  actor: apiKeyActorSchema.optional(),
});
export const triggerWebhookKeyRevokeSchema = triggerWebhookKeyListSchema.extend({ id: z.uuid() });
export const triggerWebhookKeyRotateSchema = z
  .object({ id: z.uuid(), overlapSeconds: z.number().int().min(0).max(86400).default(3600) })
  .strict();

export const triggerWebhookKeyListResultSchema = z.object({ keys: z.array(apiKeySummarySchema) });
export const triggerWebhookKeyRevealSchema = z.object({
  summary: apiKeySummarySchema,
  secret: z.string().min(1),
  actorAllowedByTrigger: z.boolean(),
});

export type TriggerWebhookKeyCreate = z.input<typeof triggerWebhookKeyCreateSchema>;

export const rotateSigningSecretSchema = z
  .object({
    id: z.uuid(),
    expectedCurrentVersionId: z.uuid(),
    overlapSeconds: z
      .number()
      .int()
      .min(0)
      .max(72 * 3600)
      .default(3600),
  })
  .strict();

export const retireSigningSecretSchema = z
  .object({
    id: z.uuid(),
    expectedPreviousVersionId: z.uuid(),
  })
  .strict();

export type WebhookSigningAuthentication = z.infer<typeof webhookSigningAuthenticationSchema>;
export type WebhookSigningSummary = z.infer<typeof webhookSigningSummarySchema>;
