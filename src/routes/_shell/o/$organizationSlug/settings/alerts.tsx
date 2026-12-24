import { createFileRoute } from "@tanstack/react-router";
import { AlertsPanel } from "../../../../../alerts/panel.js";

export const Route = createFileRoute("/_shell/o/$organizationSlug/settings/alerts")({
  staticData: { breadcrumb: "Alerts" },
  component: AlertsPanel,
});
