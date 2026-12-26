import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { z } from "zod";
import { OrganizationUsagePanel } from "../../../../../usage/panel.js";
import { DEFAULT_USAGE_RANGE, USAGE_RANGES, type UsageRange } from "../../../../../usage/range.js";

export const Route = createFileRoute("/_shell/o/$organizationSlug/settings/usage")({
  staticData: { breadcrumb: "Usage" },
  validateSearch: z.object({ range: z.enum(USAGE_RANGES).optional().catch(undefined) }),
  component: Usage,
});

function Usage() {
  const { range = DEFAULT_USAGE_RANGE } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const changeRange = useCallback(
    (next: UsageRange) => {
      void navigate({
        search: { range: next === DEFAULT_USAGE_RANGE ? undefined : next },
        replace: true,
      });
    },
    [navigate],
  );
  return <OrganizationUsagePanel range={range} onRangeChange={changeRange} />;
}
