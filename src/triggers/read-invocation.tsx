import { useServerFn } from "@tanstack/react-start";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Section } from "../components/app/section.js";
import { useSnapshotQuery } from "../queries/index.js";
import { webhookSettings } from "../webhooks/functions.js";
import type { ManualAccess } from "./run-now-reason.js";
import { WebhookInvocation } from "./webhook-card.js";
import { WebhookKeys } from "./webhook-keys.js";

export function TriggerInvocation({
  organizationSlug,
  triggerName,
  manual,
  enabled,
  canManage,
  access,
}: {
  organizationSlug: string;
  triggerName: string;
  manual: boolean;
  enabled: boolean;
  canManage: boolean;
  access: ManualAccess;
}) {
  return (
    <>
      <Section title="How to invoke">
        {manual ? (
          <ManualInvocation
            organizationSlug={organizationSlug}
            triggerName={triggerName}
            enabled={enabled}
            access={access}
          />
        ) : (
          <p>This trigger runs when its configured event arrives.</p>
        )}
      </Section>
      {manual && canManage ? (
        <WebhookKeys
          organizationSlug={organizationSlug}
          triggerName={triggerName}
          enabled={enabled}
        />
      ) : null}
    </>
  );
}

function ManualInvocation({
  organizationSlug,
  triggerName,
  enabled,
  access,
}: {
  organizationSlug: string;
  triggerName: string;
  enabled: boolean;
  access: ManualAccess;
}) {
  const load = useServerFn(webhookSettings);
  const settings = useSnapshotQuery({
    queryKey: ["webhooks", "settings", organizationSlug],
    queryFn: () => load(),
  });
  if (settings.status === "pending") return <LoadingLine>Loading webhook address</LoadingLine>;
  if (settings.status === "error") {
    return (
      <FailureAlert
        title="Webhook address unavailable"
        error={settings.error}
        fallback="Hub couldn't load the webhook address."
        onRetry={settings.refetch}
      />
    );
  }
  return (
    <>
      <p>{invocationText(access, enabled)}</p>
      <WebhookInvocation
        baseUrl={settings.data.baseUrl}
        triggerName={triggerName}
        enabled={enabled}
        saved
      />
    </>
  );
}

function invocationText(access: ManualAccess, enabled: boolean): string {
  if (access === "run-now") return "Use Run now or send an authenticated webhook request.";
  if (access === "webhook") return "Send an authenticated webhook request.";
  return enabled
    ? "Run now and webhook requests are unavailable because no one is allowed to run this trigger."
    : "Run now and webhook requests are unavailable while this trigger is off.";
}
