import { useMemo } from "react";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useActiveAccount } from "../../auth/active-account.js";

export const Route = createFileRoute("/_shell/triggers")({ component: TriggerShortcut });

function TriggerShortcut() {
  const account = useActiveAccount();
  const organizationSlug = account.organization.slug;
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  return <Navigate to="/o/$organizationSlug/triggers" params={params} replace />;
}
