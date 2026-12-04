import { LIST_PROVIDER_LABELS, type ListProvider } from "./list-providers.js";

export function runSourceLabel(source: string, provider: ListProvider): string {
  if (source === "manual.run") return "Run now";
  if (source === "webhook.received") return LIST_PROVIDER_LABELS.webhook;
  if (source === "github.notification") return LIST_PROVIDER_LABELS.github;
  return LIST_PROVIDER_LABELS[provider];
}
