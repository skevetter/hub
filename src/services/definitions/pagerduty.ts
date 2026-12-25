import type { ServiceDefinition } from "../types.js";

// https://docs.pagerduty.com/developer/api/reference/rest/incidents/create-incident
// https://docs.pagerduty.com/developer/api/reference/rest/incidents/list-incidents
// https://docs.pagerduty.com/developer/api/reference/rest/incidents/create-incident-note
// Its hosted MCP server signs in with OAuth only, so there is none to offer here.
const API = "https://api.pagerduty.com";
const FROM = { from: "PAGERDUTY_FROM_EMAIL" };

export const PAGERDUTY: ServiceDefinition = {
  id: "pagerduty",
  name: "PagerDuty",
  hosts: ["api.pagerduty.com"],
  keyName: "pagerduty",
  keyHelp:
    "Create a REST API key under Integrations, API Access Keys. It must be allowed to write incidents.",
  keyHelpUrl: "https://docs.pagerduty.com/developer/authentication",
  authHeader: { name: "authorization", format: "Token token={key}" },
  extraHeaders: { accept: "application/vnd.pagerduty+json;version=2" },
  check: { method: "GET", url: `${API}/incidents?limit=1` },
  actions: [
    {
      id: "create-incident",
      title: "Create an incident",
      request: {
        method: "POST",
        url: `${API}/incidents`,
        headers: FROM,
        body: {
          incident: {
            type: "incident",
            title: "Incident opened by Paseo Hub",
            service: { id: "PAGERDUTY_SERVICE_ID", type: "service_reference" },
          },
        },
      },
    },
    {
      id: "list-incidents",
      title: "List open incidents",
      request: {
        method: "GET",
        url: `${API}/incidents?statuses[]=triggered&statuses[]=acknowledged`,
      },
    },
    {
      id: "add-note",
      title: "Add a note to an incident",
      request: {
        method: "POST",
        url: `${API}/incidents/PAGERDUTY_INCIDENT_ID/notes`,
        headers: FROM,
        body: { note: { content: "Note from Paseo Hub" } },
      },
    },
  ],
};
