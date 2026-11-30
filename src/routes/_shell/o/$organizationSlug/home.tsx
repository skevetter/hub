import { createFileRoute } from "@tanstack/react-router";
import { HomePanel } from "../../../../home/panel.js";
import { HomePendingSkeleton } from "../../../../home/loading.js";

export const Route = createFileRoute("/_shell/o/$organizationSlug/home")({
  staticData: { breadcrumb: "Home", pendingSkeleton: <HomePendingSkeleton /> },
  component: HomePanel,
});
