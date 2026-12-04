import type { RunDetailSnapshot } from "./run-events.js";

export function progressMessageLabel(
  detail: Pick<RunDetailSnapshot, "progress" | "progressMessagesEnabled" | "progressUnavailable"> &
    Partial<Pick<RunDetailSnapshot, "run">>,
) {
  const summary = detail.run?.payloadSummary?.progress;
  if (summary !== undefined) {
    if (summary.status === "posted") return "Posted";
    return summary.status === "failed" ? "Posting failed" : "Unavailable";
  }
  const progress = detail.progress;
  if (progress === null && detail.progressUnavailable) return "Unavailable";
  if (progress === null)
    return detail.progressMessagesEnabled
      ? "Off for this trigger"
      : "Not posted: this Hub has progress messages off";
  return liveProgressMessageLabel(progress);
}

function liveProgressMessageLabel(progress: NonNullable<RunDetailSnapshot["progress"]>) {
  if (progress.state === "active" || progress.state === "finished") {
    const providers = { github: "GitHub", slack: "Slack", linear: "Linear" };
    return `Posted to ${providers[progress.provider]}`;
  }
  if (progress.state === "gone") return "Message was deleted";
  if (progress.state === "pending" || progress.state === "creating") return "Not posted yet";
  const reasons: Record<string, string> = {
    public_repository: "public repository",
    visibility_changed: "repository became public",
    no_credential: "no credential",
    org_not_mapped: "this organization is not approved for the GitHub credential",
    repo_not_allowed: "this repository is not approved for the GitHub credential",
    no_destination: "no place to post",
  };
  return `Not posted: ${progress.failure === null ? "could not confirm the message was created" : (reasons[progress.failure] ?? "could not confirm the message was created")}`;
}

export function progressMessageIsSetting(
  detail: Pick<RunDetailSnapshot, "progress" | "progressUnavailable"> &
    Partial<Pick<RunDetailSnapshot, "run">>,
) {
  return (
    detail.run?.payloadSummary?.progress === undefined &&
    detail.progress === null &&
    !detail.progressUnavailable
  );
}
