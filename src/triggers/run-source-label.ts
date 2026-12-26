import { LIST_PROVIDER_LABELS, type ListProvider } from "./list-providers.js";

/** Where a run came from, saying so when it was a test. */
export function runSourceLabel(
  source: string,
  provider: ListProvider,
  { test, viaApi }: { test?: unknown; viaApi?: true | undefined } = {},
): string {
  const label = viaApi ? "API" : originLabel(source, provider);
  return test === undefined || test === false ? label : `Test · ${label}`;
}

function originLabel(source: string, provider: ListProvider): string {
  if (source === "manual.run") return "Run now";
  if (source === "webhook.received") return LIST_PROVIDER_LABELS.webhook;
  if (source === "github.notification") return LIST_PROVIDER_LABELS.github;
  return LIST_PROVIDER_LABELS[provider];
}
