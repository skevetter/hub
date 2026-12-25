import type { ServiceDefinition } from "../types.js";

// https://developers.notion.com/reference/post-page
// https://developers.notion.com/reference/post-search
// https://developers.notion.com/reference/get-self
// Its hosted MCP server signs in with OAuth only, so there is none to offer here.
const API = "https://api.notion.com/v1";

export const NOTION: ServiceDefinition = {
  id: "notion",
  name: "Notion",
  hosts: ["api.notion.com"],
  keyName: "notion",
  keyHelp:
    "Create an internal connection, copy its token, and share the pages it may use with the connection.",
  keyHelpUrl: "https://developers.notion.com/docs/authorization",
  authHeader: { name: "authorization", format: "Bearer {key}" },
  extraHeaders: { "notion-version": "2026-03-11" },
  check: { method: "GET", url: `${API}/users/me` },
  actions: [
    {
      id: "create-page",
      title: "Create a page under a page",
      request: {
        method: "POST",
        url: `${API}/pages`,
        body: {
          parent: { page_id: "NOTION_PAGE_ID" },
          properties: { title: { title: [{ text: { content: "Page from Paseo Hub" } }] } },
        },
      },
    },
    {
      id: "search",
      title: "Search page titles",
      request: {
        method: "POST",
        url: `${API}/search`,
        body: { query: "NOTION_QUERY", page_size: 10 },
      },
    },
  ],
};
