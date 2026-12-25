import type { ServiceDefinition } from "../types.js";

// https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization
// https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/
const API = "https://api.trello.com/1";

export const TRELLO: ServiceDefinition = {
  id: "trello",
  name: "Trello",
  hosts: ["api.trello.com"],
  keyName: "trello",
  keyHelp:
    "Create a Power-Up to get an API key, then follow the Token link beside it for a token with read and write access.",
  keyHelpUrl: "https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/",
  credential: {
    fields: [
      { id: "key", label: "API key", secret: false },
      { id: "token", label: "Token", secret: true },
    ],
    compose: (values) =>
      `oauth_consumer_key="${values["key"] ?? ""}", oauth_token="${values["token"] ?? ""}"`,
  },
  authHeader: { name: "authorization", format: "OAuth {key}" },
  check: { method: "GET", url: `${API}/members/me` },
  actions: [
    {
      id: "create-card",
      title: "Create a card",
      request: {
        method: "POST",
        url: `${API}/cards?idList=TRELLO_LIST_ID&name=Card+from+Paseo+Hub`,
      },
    },
    {
      id: "add-comment",
      title: "Comment on a card",
      request: {
        method: "POST",
        url: `${API}/cards/TRELLO_CARD_ID/actions/comments?text=Comment+from+Paseo+Hub`,
      },
    },
  ],
};
