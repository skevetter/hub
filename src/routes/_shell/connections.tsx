import { useMemo } from "react";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useActiveAccount } from "../../auth/active-account.js";
import { connectionReturnSearchSchema } from "../../connections/result-contract.js";

/**
 * The connections landing. A provider callback that could not be tied to the attempt that
 * started it does not know which organization to return to, so it returns here; the active
 * organization's connections page is the only place that reads what it carries.
 */
export const Route = createFileRoute("/_shell/connections")({
  validateSearch: connectionReturnSearchSchema,
  component: ConnectionsLanding,
});

function ConnectionsLanding() {
  const account = useActiveAccount();
  const organizationSlug = account.organization.slug;
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  const search = Route.useSearch();
  return <Navigate to="/o/$organizationSlug/connections" params={params} search={search} replace />;
}
