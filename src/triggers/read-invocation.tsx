import { useServerFn } from "@tanstack/react-start";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Section } from "../components/app/section.js";
import { useSnapshotQuery } from "../queries/index.js";
import { webhookSettings } from "../webhooks/functions.js";
import { WebhookInvocation } from "./webhook-card.js";
import { WebhookKeys } from "./webhook-keys.js";

export function TriggerInvocation({
  organizationSlug,
  triggerName,
  manual,
  enabled,
  canManage,
  runNowAvailable,
}: {
  organizationSlug: string;
  triggerName: string;
  manual: boolean;
  enabled: boolean;
  canManage: boolean;
  runNowAvailable: boolean;
}) {
  return (
    <>
      <Section title="How to invoke">
        {manual ? (
          <ManualInvocation
            organizationSlug={organizationSlug}
            triggerName={triggerName}
            enabled={enabled}
            runNowAvailable={runNowAvailable}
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
  runNowAvailable,
}: {
  organizationSlug: string;
  triggerName: string;
  enabled: boolean;
  runNowAvailable: boolean;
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
      <p>
        {runNowAvailable
          ? "Use Run now or send an authenticated webhook request."
          : "Send an authenticated webhook request."}
      </p>
      <WebhookInvocation
        baseUrl={settings.data.baseUrl}
        triggerName={triggerName}
        enabled={enabled}
        saved
      />
    </>
  );
}
