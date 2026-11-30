import { CardSkeleton } from "../components/app/card.js";
import { FigureSkeleton, Figures } from "../components/app/figure.js";
import { PageHeader } from "../components/app/page.js";

export function HomeLoading() {
  return (
    <div role="group" aria-busy="true" aria-label="Loading Home">
      <div className="grid gap-8">
        <Figures label="Loading overview" columns={4}>
          {Array.from({ length: 4 }, (_, position) => (
            <FigureSkeleton key={position} />
          ))}
        </Figures>
        <CardSkeleton lines={4} />
        <CardSkeleton lines={3} />
      </div>
    </div>
  );
}

/** Home before its route can read anything: the real title over the shape of the figures it will show. */
export function HomePendingSkeleton() {
  return (
    <>
      <PageHeader title="Home" />
      <HomeLoading />
    </>
  );
}
