#!/usr/bin/env node
import { access, appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

const sdk = await import(pathToFileURL(requiredEnvironment("HUB_E2E_ACP_SDK")).href);

class PhaseFiveAgent {
  constructor(connection) {
    this.connection = connection;
  }

  async initialize() {
    return { protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  }

  async newSession(params) {
    this.cwd = params.cwd;
    this.hubMcp = params.mcpServers?.find((server) => server.name === "hub");
    return {
      sessionId: crypto.randomUUID(),
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      },
    };
  }

  async loadSession(params) {
    const session = await this.newSession(params);
    return { modes: session.modes };
  }

  async authenticate() {
    return {};
  }

  async setSessionMode() {
    return {};
  }

  async cancel() {}

  async prompt(params) {
    const prompt = params.prompt
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const service = requestedService(prompt);
    const output = `phase-five:${service}`;
    const { sessionExecutionId, executionId, executionArgs } = executionFromPrompt(
      prompt,
      this.hubMcp,
    );
    const replies =
      service === "mcp-capability" && this.hubMcp
        ? await checkReplies(() => this.hubMcp, executionArgs, output)
        : { replySucceeded: null, duplicateRejected: null };
    await appendFile(
      requiredEnvironment("HUB_E2E_ACP_RECORD_FILE"),
      `${JSON.stringify({
        prompt,
        cwd: this.cwd,
        output,
        executionId,
        completionUrl: this.hubMcp?.url ?? null,
        ...replies,
        secretCompletionEnvPresent: [
          "PASEO_HUB_EXECUTION_ID",
          "PASEO_HUB_EXECUTION_DONE_URL",
          "PASEO_HUB_EXECUTION_DONE_TOKEN",
          "PASEO_HUB_EXECUTION_ID",
        ].some((name) => process.env[name] !== undefined),
      })}\n`,
    );
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: output,
        },
      },
    });
    if (service === "credential-restart") await waitForCompletionFile();
    if (service === "tool-restart") await this.runGatedTool(params.sessionId);
    if (service === "daemon-restart" || prompt.includes("daemon-restart"))
      await runUntilInterrupted();
    if (this.hubMcp) await finishPrompt(this.hubMcp, sessionExecutionId, executionArgs);
    return { stopReason: "end_turn" };
  }

  // One tool call that stays open until the test opens the gate.
  async runGatedTool(sessionId) {
    const call = { toolCallId: "gated-tool", title: "Wait for the gate", kind: "execute" };
    await this.connection.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "tool_call", ...call, status: "in_progress" },
    });
    await waitForFile(requiredEnvironment("HUB_E2E_TOOL_GATE"));
    await this.connection.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "tool_call_update", ...call, status: "completed" },
    });
    await appendFile(
      requiredEnvironment("HUB_E2E_ACP_RECORD_FILE"),
      `${JSON.stringify({ toolFinished: true })}\n`,
    );
    // The turn stays open until Hub is back, as a turn with more work to do would.
    await waitForCompletionFile();
    await this.connection.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "-done" } },
    });
  }
}

function requestedService(prompt) {
  return /Deploy ([^ ]+) for/u.exec(prompt)?.[1] ?? "unknown";
}

function executionFromPrompt(prompt, server) {
  const sessionExecutionId = /Hub execution: ([a-f0-9-]+)/u.exec(prompt)?.[1];
  const executionId = sessionExecutionId ?? (server ? executionIdFromMcp(server) : null);
  const executionArgs = sessionExecutionId ? { executionId: sessionExecutionId } : {};
  return { sessionExecutionId, executionId, executionArgs };
}

async function checkReplies(server, executionArgs, output) {
  await initializeMcp(server());
  const reply = await callMcp(server(), 2, "tools/call", {
    name: "reply",
    arguments: { ...executionArgs, content: output },
  });
  const duplicate = await callMcp(server(), 3, "tools/call", {
    name: "reply",
    arguments: { ...executionArgs, content: `${output}:duplicate` },
  });
  return {
    replySucceeded: reply.result?.isError !== true,
    duplicateRejected: duplicate.result?.isError === true,
  };
}

function waitForCompletionFile() {
  return waitForFile(requiredEnvironment("HUB_E2E_COMPLETE_GATE"));
}

async function waitForFile(gate) {
  while (
    !(await access(gate).then(
      () => true,
      () => false,
    ))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function finishPrompt(server, sessionExecutionId, executionArgs) {
  if (!sessionExecutionId) {
    await scheduleHubCompletion(server);
    return;
  }
  const finish = await callMcp(server, 4, "tools/call", {
    name: "finish_execution",
    arguments: executionArgs,
  });
  if (finish.result?.isError) throw new Error(JSON.stringify(finish));
}

async function scheduleHubCompletion(server) {
  const executionId = executionIdFromMcp(server);
  const jobs = requiredEnvironment("HUB_E2E_COMPLETION_JOBS");
  await mkdir(jobs, { recursive: true });
  const jobPath = join(jobs, `${executionId}.json`);
  const temporaryPath = `${jobPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(server), { mode: 0o600 });
  await rename(temporaryPath, jobPath);
}

async function initializeMcp(server) {
  await callMcp(server, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "hub-e2e", version: "1" },
  });
}

async function callMcp(server, id, method, params) {
  if (!server || server.type !== "http") throw new Error("Hub MCP server was not materialized");
  const response = await fetch(server.url, {
    method: "POST",
    headers: mcpHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`MCP ${method} failed: ${response.status}`);
  const body = await readMcpMessage(response);
  if (body.error) throw new Error(`MCP ${method} protocol error: ${JSON.stringify(body.error)}`);
  return body;
}

/**
 * A stateless 2025-era MCP exchange answers as one SSE event; an error before
 * dispatch answers as plain JSON.
 * @param {Response} response
 */
async function readMcpMessage(response) {
  const text = await response.text();
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return JSON.parse(text);
  }
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0);
  const message = data.at(-1);
  if (message === undefined) throw new Error("MCP event stream carried no message");
  return JSON.parse(message);
}

function mcpHeaders(server) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...Object.fromEntries((server?.headers ?? []).map((header) => [header.name, header.value])),
  };
}

function executionIdFromMcp(server) {
  if (!server) throw new Error("Hub MCP server was not materialized");
  const match = /\/agent-executions\/([^/]+)\/mcp$/u.exec(new URL(server.url).pathname);
  if (!match?.[1]) throw new Error("Hub MCP URL has no execution ID");
  return decodeURIComponent(match[1]);
}

async function runUntilInterrupted() {
  await new Promise(() => undefined);
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin);
new sdk.AgentSideConnection(
  (connection) => new PhaseFiveAgent(connection),
  sdk.ndJsonStream(output, input),
);
