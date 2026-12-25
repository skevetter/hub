import { createFileRoute, Navigate } from "@tanstack/react-router";

// Team is the section every role can read, so it is the settings landing.
export const Route = createFileRoute("/_shell/o/$organizationSlug/settings/")({
  component: SettingsLanding,
});

function SettingsLanding() {
  const params = Route.useParams();
  return <Navigate to="/o/$organizationSlug/settings/team" params={params} replace />;
}
