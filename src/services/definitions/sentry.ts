import type { ServiceDefinition } from "../types.js";

// https://docs.sentry.io/api/events/list-an-organizations-issues/
// https://docs.sentry.io/api/events/update-an-issue/
// https://docs.sentry.io/api/releases/create-a-new-release-for-an-organization/
const API = "https://sentry.io/api/0";

export const SENTRY: ServiceDefinition = {
  id: "sentry",
  name: "Sentry",
  hosts: ["sentry.io"],
  keyName: "sentry",
  keyHelp:
    "Create an auth token with the org:read, event:write and project:releases scopes, under Settings, Developer settings.",
  keyHelpUrl: "https://docs.sentry.io/api/permissions/",
  authHeader: { name: "authorization", format: "Bearer {key}" },
  check: { method: "GET", url: `${API}/organizations/` },
  actions: [
    {
      id: "list-issues",
      title: "List unresolved issues",
      request: {
        method: "GET",
        url: `${API}/organizations/SENTRY_ORG/issues/?query=is:unresolved&statsPeriod=24h`,
      },
    },
    {
      id: "resolve-issue",
      title: "Resolve an issue",
      request: {
        method: "PUT",
        url: `${API}/organizations/SENTRY_ORG/issues/SENTRY_ISSUE_ID/`,
        body: { status: "resolved" },
      },
    },
    {
      id: "comment-issue",
      title: "Comment on an issue",
      request: {
        method: "POST",
        url: `${API}/organizations/SENTRY_ORG/issues/SENTRY_ISSUE_ID/comments/`,
        body: { text: "Looked into by Paseo Hub." },
      },
    },
    {
      id: "create-release",
      title: "Create a release",
      request: {
        method: "POST",
        url: `${API}/organizations/SENTRY_ORG/releases/`,
        body: { version: "SENTRY_VERSION", projects: ["SENTRY_PROJECT"] },
      },
    },
  ],
};
