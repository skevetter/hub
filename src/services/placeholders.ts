/** What a catalog action leaves for the author to fill in. Saving refuses any that remain. */
export const SERVICE_PLACEHOLDERS = [
  "GITLAB_MR_IID",
  "GITLAB_PROJECT_ID",
  "JIRA_HOST",
  "JIRA_ISSUE_KEY",
  "JIRA_ISSUE_TYPE_ID",
  "JIRA_PROJECT_KEY",
  "NOTION_PAGE_ID",
  "NOTION_QUERY",
  "PAGERDUTY_FROM_EMAIL",
  "PAGERDUTY_INCIDENT_ID",
  "PAGERDUTY_SERVICE_ID",
  "SENTRY_ISSUE_ID",
  "SENTRY_ORG",
  "SENTRY_PROJECT",
  "SENTRY_VERSION",
  "TRELLO_CARD_ID",
  "TRELLO_LIST_ID",
] as const;

const PLACEHOLDER = new RegExp(
  `(?<![A-Z0-9_])(?:${SERVICE_PLACEHOLDERS.join("|")})(?![A-Z0-9_])`,
  "u",
);

/** The first placeholder still in any string of `value`. */
export function leftoverPlaceholder(value: unknown): string | undefined {
  if (typeof value === "string") return PLACEHOLDER.exec(value)?.[0];
  if (typeof value !== "object" || value === null) return undefined;
  for (const entry of Object.values(value)) {
    const found = leftoverPlaceholder(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}
