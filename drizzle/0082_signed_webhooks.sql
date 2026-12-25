CREATE TABLE "webhook_provided_secrets" (
	"api_key_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_api_keys" DROP CONSTRAINT "organization_api_keys_webhook_auth_check";--> statement-breakpoint
ALTER TABLE "organization_api_keys" ADD COLUMN "webhook_signature_header" text;--> statement-breakpoint
ALTER TABLE "organization_api_keys" ADD COLUMN "webhook_signature_prefix" text;--> statement-breakpoint
ALTER TABLE "organization_api_keys" ADD COLUMN "webhook_secret_source" text;--> statement-breakpoint
ALTER TABLE "webhook_provided_secrets" ADD CONSTRAINT "webhook_provided_secrets_parent_fk" FOREIGN KEY ("organization_id","api_key_id") REFERENCES "public"."organization_api_keys"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_api_keys" ADD CONSTRAINT "organization_api_keys_webhook_auth_check" CHECK ((
        "organization_api_keys"."webhook_auth_mode" is null and "organization_api_keys"."webhook_signature_profile" is null
        and "organization_api_keys"."webhook_target_trigger_id" is null and "organization_api_keys"."webhook_signature_header" is null
        and "organization_api_keys"."webhook_signature_prefix" is null and "organization_api_keys"."webhook_secret_source" is null
      ) or (
        "organization_api_keys"."webhook_auth_mode" is not null and "organization_api_keys"."webhook_auth_mode" = 'hmac'
        and "organization_api_keys"."webhook_signature_profile" is not null
        and "organization_api_keys"."webhook_signature_profile" in ('github_sha256', 'hmac_sha256_hex', 'shared_token', 'stripe', 'standard_webhooks')
        and ("organization_api_keys"."webhook_signature_header" is not null)
          = ("organization_api_keys"."webhook_signature_profile" in ('hmac_sha256_hex', 'shared_token'))
        and ("organization_api_keys"."webhook_signature_prefix" is null or "organization_api_keys"."webhook_signature_profile" = 'hmac_sha256_hex')
        and coalesce("organization_api_keys"."webhook_secret_source", 'generated') in ('generated', 'provided')
        and "organization_api_keys"."webhook_target_trigger_id" is not null and "organization_api_keys"."actor" is not null
        and "organization_api_keys"."scopes" = ARRAY['events:send']::text[]
        and "organization_api_keys"."allowed_triggers" is not null and cardinality("organization_api_keys"."allowed_triggers") = 1
        and coalesce("organization_api_keys"."allowed_triggers"[1] ~ '^[a-z][a-z0-9_-]*$', false)
      ));