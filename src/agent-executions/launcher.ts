import { buildAgentDeepLink } from "@getpaseo/protocol/agent-deep-link";
import type { BrowserOrganizationAccess } from "../auth/browser-organization-access.js";
import { ProductRequestError } from "../auth/organization-access.js";
import type { AgentExecutionRecord, Database } from "../db/types.js";
import { parseExecutionLinkId } from "./link.js";

const privacyHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};
const installUrl = "https://paseo.sh/download";

type Accounts = Pick<BrowserOrganizationAccess, "resolveAccount">;

/** The page a reply's "Open in Paseo" link lands on: it signs the reader in, then hands off. */
export function createExecutionLauncher(database: Database | null, auth: Accounts | undefined) {
  return async (request: Request, id: string): Promise<Response> => {
    const executionId = parseExecutionLinkId(id);
    if (executionId === undefined || database === null || auth === undefined) return notFound();

    const userId = await signedInUserId(auth, request);
    if (userId === undefined) return signIn(executionId);

    const found = await findForMember(database, executionId, userId);
    if (found === undefined) return notFound();
    return launchPage(database, found);
  };
}

async function signedInUserId(auth: Accounts, request: Request): Promise<string | undefined> {
  try {
    return (await auth.resolveAccount(request)).account.id;
  } catch (error) {
    if (!(error instanceof ProductRequestError)) throw error;
    const status = error.response().status;
    if (status !== 401 && status !== 403) throw error;
    return undefined;
  }
}

function signIn(executionId: string): Response {
  const resume = new URLSearchParams({ openExecution: executionId });
  return new Response(null, {
    status: 303,
    headers: { ...privacyHeaders, location: `/?${resume.toString()}` },
  });
}

/** Answers the same "nothing" for an unknown run and for one in another organization. */
async function findForMember(database: Database, executionId: string, userId: string) {
  const execution = await database.findAgentExecutionById(executionId);
  if (execution === undefined) return undefined;
  const slug = await database.findOrganizationSlugById(execution.organizationId);
  if (slug === undefined) return undefined;
  const tenant = await database.resolveTenantRouteAccess(userId, slug);
  if (tenant?.organization.id !== execution.organizationId) return undefined;
  return { execution, slug };
}

async function launchPage(
  database: Database,
  { execution, slug }: { execution: AgentExecutionRecord; slug: string },
): Promise<Response> {
  const deepLink = await agentDeepLink(database, execution);
  if (deepLink === undefined) return notFound();
  const runPath = await runPagePath(database, execution, slug);
  return page(
    "Open in Paseo",
    `<p>Open this agent session in the Paseo app.</p>
      <p><a class="primary" href="${escapeHtml(deepLink)}">Open in Paseo</a></p>
      <nav aria-label="Other options">
        <a href="${escapeHtml(runPath)}">View in Hub</a>
        <a href="${installUrl}">Install Paseo</a>
      </nav>`,
  );
}

async function agentDeepLink(database: Database, execution: AgentExecutionRecord) {
  const { daemonId, daemonAgentId, organizationId } = execution;
  if (daemonId === null || daemonAgentId === null || daemonAgentId.trim() === "") return undefined;
  const daemon = await database.findDaemonForOrganization(organizationId, daemonId);
  if (daemon === undefined || daemon.serverId.trim() === "") return undefined;
  return buildAgentDeepLink({ serverId: daemon.serverId, agentId: daemonAgentId });
}

/** The run's own page, or the Activity list for an execution that belongs to no run. */
async function runPagePath(database: Database, execution: AgentExecutionRecord, slug: string) {
  const activity = `/o/${encodeURIComponent(slug)}/activity`;
  if (execution.workflowStepRunId === null) return activity;
  const step = await database.findWorkflowStepRunById(execution.workflowStepRunId);
  return step === undefined ? activity : `${activity}/${encodeURIComponent(step.triggerRunId)}`;
}

function notFound(): Response {
  return new Response("Not Found", { status: 404, headers: privacyHeaders });
}

/** A standalone document, so the hand-off works before any script has loaded. */
function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Paseo Hub</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 16px; min-height: 100svh; box-sizing: border-box;
      display: grid; place-items: center; font: 15px/24px system-ui, sans-serif;
      background: light-dark(#f7f7f4, #111111); color: light-dark(#111111, #ededea); }
    main { width: min(100%, 30rem); border-top: 2px solid currentColor; }
    h1 { font-size: 32px; line-height: 36px; }
    a { color: inherit; display: inline-block; min-height: 44px; line-height: 44px; }
    .primary { padding: 0 16px; border-radius: 2px; text-decoration: none;
      background: light-dark(#111111, #ededea); color: light-dark(#f7f7f4, #111111); }
    nav { display: flex; flex-wrap: wrap; gap: 0 16px; }
  </style>
</head>
<body><main><h1>${title}</h1>${body}</main></body>
</html>`,
    {
      headers: {
        ...privacyHeaders,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
