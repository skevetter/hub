import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/.well-known/$")({
  server: {
    handlers: {
      GET: wellKnownNotFound,
      HEAD: wellKnownNotFound,
      POST: wellKnownNotFound,
      PUT: wellKnownNotFound,
      PATCH: wellKnownNotFound,
      DELETE: wellKnownNotFound,
      OPTIONS: wellKnownNotFound,
    },
  },
});

// Hub publishes no well-known resources. Without this route a probe that asks for JSON reaches
// the page router, which rejects it as a non-HTML request instead of answering 404.
function wellKnownNotFound(): Response {
  return Response.json(
    {
      error: "not_found",
      message: "This Paseo Hub does not publish this well-known resource.",
    },
    { status: 404 },
  );
}
