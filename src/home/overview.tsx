import type { HomeSnapshot } from "./dashboard.js";
import { HomeLatestRuns } from "./latest-runs.js";
import { HomeNeedsYou } from "./needs-you-figures.js";
import { HomeRuns } from "./runs-chart.js";

/** What the page is for: does anything need a person, what ran, and how are runs going. */
export function HomeOverview({ data }: { data: HomeSnapshot }) {
  return (
    <>
      <HomeNeedsYou data={data} />
      <HomeLatestRuns runs={data.runs} organizationSlug={data.organization.slug} />
      <HomeRuns days={data.runDays} cost={data.runCost} organizationSlug={data.organization.slug} />
    </>
  );
}
