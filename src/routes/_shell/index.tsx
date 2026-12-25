import { useMemo } from "react";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useActiveAccount } from "../../auth/active-account.js";

export const Route = createFileRoute("/_shell/")({
  component: DashboardLanding,
});

function DashboardLanding() {
  const account = useActiveAccount();
  const organizationSlug = account.organization.slug;
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  return <Navigate to="/o/$organizationSlug/home" params={params} replace />;
}
