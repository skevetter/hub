import { createFileRoute } from "@tanstack/react-router";
import { ProfilePanel } from "../../../../../auth/profile-panel.js";

export const Route = createFileRoute("/_shell/o/$organizationSlug/settings/profile")({
  staticData: { breadcrumb: "Profile" },
  component: ProfilePanel,
});
