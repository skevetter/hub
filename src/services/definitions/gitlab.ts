import type { ServiceDefinition } from "../types.js";

// https://docs.gitlab.com/api/issues
// https://docs.gitlab.com/api/notes/
// https://docs.gitlab.com/api/users/
// https://docs.gitlab.com/ee/api/rest/authentication.html
// Its hosted MCP server signs in with OAuth only, so there is none to offer here.
const API = "https://gitlab.com/api/v4";

export const GITLAB: ServiceDefinition = {
  id: "gitlab",
  name: "GitLab",
  hosts: ["gitlab.com"],
  keyName: "gitlab",
  keyHelp: "Create a personal, project or group access token with the api scope.",
  keyHelpUrl: "https://docs.gitlab.com/user/profile/personal_access_tokens/",
  authHeader: { name: "authorization", format: "Bearer {key}" },
  check: { method: "GET", url: `${API}/user` },
  actions: [
    {
      id: "create-issue",
      title: "Create an issue",
      request: {
        method: "POST",
        url: `${API}/projects/GITLAB_PROJECT_ID/issues`,
        body: { title: "Issue opened by Paseo Hub" },
      },
    },
    {
      id: "comment-merge-request",
      title: "Comment on a merge request",
      request: {
        method: "POST",
        url: `${API}/projects/GITLAB_PROJECT_ID/merge_requests/GITLAB_MR_IID/notes`,
        body: { body: "Comment from Paseo Hub" },
      },
    },
  ],
};
