import type { ServiceDefinition } from "../types.js";

// https://www.atlassian.com/blog/developer/creating-a-jira-cloud-issue-in-a-single-rest-call
// https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/
// https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-myself/
// https://support.atlassian.com/atlassian-rovo-mcp-server/docs/configuring-authentication-via-api-token
const API = "https://JIRA_HOST/rest/api/3";

/** Jira takes the account and its token together, as HTTP basic authentication spells them. */
function basic(values: Readonly<Record<string, string>>): string {
  const bytes = new TextEncoder().encode(`${values["email"] ?? ""}:${values["token"] ?? ""}`);
  return btoa(String.fromCodePoint(...bytes));
}

function document(text: string) {
  return {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

export const JIRA: ServiceDefinition = {
  id: "jira",
  name: "Jira Cloud",
  hosts: ["mcp.atlassian.com"],
  ownHost: { label: "Your Jira host", suffix: ".atlassian.net", placeholder: "JIRA_HOST" },
  keyName: "jira",
  keyHelp:
    "Create an API token for your Atlassian account. It can do what your account can. The MCP server also needs an admin to allow API tokens.",
  keyHelpUrl:
    "https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/",
  credential: {
    fields: [
      { id: "email", label: "Account email", secret: false },
      { id: "token", label: "API token", secret: true },
    ],
    compose: basic,
  },
  authHeader: { name: "authorization", format: "Basic {key}" },
  check: { method: "GET", url: `${API}/myself` },
  actions: [
    {
      id: "create-issue",
      title: "Create an issue",
      request: {
        method: "POST",
        url: `${API}/issue`,
        body: {
          fields: {
            project: { key: "JIRA_PROJECT_KEY" },
            issuetype: { id: "JIRA_ISSUE_TYPE_ID" },
            summary: "Issue opened by Paseo Hub",
            description: document("Opened by Paseo Hub"),
          },
        },
      },
    },
    {
      id: "add-comment",
      title: "Comment on an issue",
      request: {
        method: "POST",
        url: `${API}/issue/JIRA_ISSUE_KEY/comment`,
        body: { body: document("Comment from Paseo Hub") },
      },
    },
  ],
  mcp: { type: "http", url: "https://mcp.atlassian.com/v2/mcp" },
};
