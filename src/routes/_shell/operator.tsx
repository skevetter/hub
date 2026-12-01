import { createFileRoute } from "@tanstack/react-router";
import { useActiveAccount } from "../../auth/active-account.js";
import { InstanceRefusal } from "../../auth/instance-settings.js";
import { LegacyInstanceRoute } from "../../shell/legacy-instance-route.js";

export const Route = createFileRoute("/_shell/operator")({
  staticData: { breadcrumb: "Operator" },
  component: LegacyOperator,
});

// Operators are sent to Instance -> Operator, so only a non-operator is ever shown this.
function LegacyOperator() {
  const { organization } = useActiveAccount();
  return (
    <LegacyInstanceRoute to="/o/$organizationSlug/settings/instance/operator">
      <InstanceRefusal section="Operator" slug={organization.slug} />
    </LegacyInstanceRoute>
  );
}
