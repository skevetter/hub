import { PanelSkeleton } from "../components/app/loading.js";
import { usePageContext, usePendingSkeleton } from "../navigation/index.js";

/**
 * What the page slot draws while its tenant or route is read: the route's own shape when it
 * declares one, the generic header over rows otherwise. One component for every pending slot,
 * so the frame, the shell and the router hold the same box and nothing moves between them.
 */
export function RoutePending({ label }: { label: string }) {
  const { tabs } = usePageContext();
  const Skeleton = usePendingSkeleton();
  if (Skeleton === undefined) return <PanelSkeleton label={label} tabs={tabs} />;
  return (
    <section aria-label={label} aria-busy="true">
      <Skeleton />
    </section>
  );
}
