import { useCallback } from "react";
import { useParams, useRouter } from "@tanstack/react-router";
import { PageHeader } from "./page.js";
import { Button } from "../ui/button.js";
import { publicRouteMessage, referenceIn } from "../../failures/reference.js";

interface RouteStateProps {
  title: string;
  description: string;
  home: string;
  retry?: () => void;
}

export function RouteState({ title, description, home, retry }: RouteStateProps) {
  return (
    <div>
      <PageHeader title={title} description={description} />
      <div className="flex flex-wrap gap-2">
        {retry === undefined ? null : <Button onClick={retry}>Retry</Button>}
        <Button asChild variant={retry === undefined ? "default" : "outline"}>
          <a href={home}>Go home</a>
        </Button>
      </div>
    </div>
  );
}

/** Someone who is signed in and not allowed here. Trying again cannot change that, so no Retry. */
export function RefusedPage({
  title,
  description,
  home,
}: {
  title: string;
  description: string;
  home: string;
}) {
  return <RouteState title={title} description={description} home={home} />;
}

export function NotFoundPage({ home = "/" }: { home?: string }) {
  return (
    <RouteState
      title="Page not found"
      description="This address does not match a page in Paseo Hub."
      home={home}
    />
  );
}

export function routeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return publicRouteMessage(message, referenceIn(message));
}

export function ErrorPage({
  error,
  home,
  retry,
}: {
  error: unknown;
  home: string;
  retry: () => void;
}) {
  return (
    <RouteState
      title="Page unavailable"
      description={routeErrorMessage(error)}
      home={home}
      retry={retry}
    />
  );
}

export function homeFor(organizationSlug: string | undefined): string {
  return organizationSlug === undefined ? "/" : `/o/${encodeURIComponent(organizationSlug)}/home`;
}

export function useRouteHome(): string {
  const params: { organizationSlug?: string } = useParams({ strict: false });
  return homeFor(params.organizationSlug);
}

export function RouteNotFound() {
  return <NotFoundPage home={useRouteHome()} />;
}

// Server-rendered loader errors arrive without a reset function.
export function RouteErrorBoundary({ error, reset }: { error: unknown; reset?: () => void }) {
  const router = useRouter();
  const home = useRouteHome();
  const retry = useCallback(() => void router.invalidate().then(() => reset?.()), [router, reset]);
  return <ErrorPage error={error} home={home} retry={retry} />;
}
