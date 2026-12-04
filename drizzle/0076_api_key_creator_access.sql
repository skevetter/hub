ALTER TABLE "organization_api_keys" ADD COLUMN "revoked_reason" text;--> statement-breakpoint
UPDATE "organization_api_keys" AS "keys"
SET "revoked_at" = now(), "revoked_reason" = 'creator_lost_manager_access'
WHERE "keys"."revoked_at" IS NULL
  AND ("keys"."expires_at" IS NULL OR "keys"."expires_at" > now())
  AND "keys"."created_by_user_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "member"
    WHERE "member"."organization_id" = "keys"."organization_id"
      AND "member"."user_id" = "keys"."created_by_user_id"
      AND "member"."role" IN ('owner', 'admin')
  );--> statement-breakpoint
DELETE FROM "organization_webhook_secrets"
WHERE "api_key_id" IN (
  SELECT "id" FROM "organization_api_keys" WHERE "revoked_reason" = 'creator_lost_manager_access'
);--> statement-breakpoint
UPDATE "daemon_enrollment_tokens"
SET "expires_at" = least("expires_at", now())
WHERE "consumed_at" IS NULL
  AND "issued_by_api_key_id" IN (
    SELECT "id" FROM "organization_api_keys" WHERE "revoked_reason" = 'creator_lost_manager_access'
  );
