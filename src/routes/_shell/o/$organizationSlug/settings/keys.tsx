import { createFileRoute } from "@tanstack/react-router";
import { StoredKeysPanel } from "../../../../../stored-keys/panel.js";

export const Route = createFileRoute("/_shell/o/$organizationSlug/settings/keys")({
  staticData: { breadcrumb: "Stored keys" },
  component: StoredKeysPanel,
});
