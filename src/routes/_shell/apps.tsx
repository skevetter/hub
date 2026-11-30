import { createFileRoute } from "@tanstack/react-router";
import { useActiveAccount } from "../../auth/active-account.js";
import { InstanceRefusal } from "../../auth/instance-settings.js";
import { LegacyInstanceRoute } from "../../shell/legacy-instance-route.js";

export const Route = createFileRoute("/_shell/apps")({
  staticData: { breadcrumb: "Apps" },
  component: LegacyApps,
});

// Operators are sent to Instance -> Apps, so only a member is ever shown this.
function LegacyApps() {
  const { organization } = useActiveAccount();
  return (
    <LegacyInstanceRoute to="/o/$organizationSlug/settings/instance/apps">
      <InstanceRefusal section="Apps" slug={organization.slug} />
    </LegacyInstanceRoute>
  );
}
