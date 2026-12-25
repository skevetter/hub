import { describe, expect, it } from "vitest";
import { validateConnectionTemplate } from "./connection-template.js";
import {
  mcpSecretTemplates,
  mcpServerConfigs,
  McpServersSchema,
  validateMcpServers,
  type AuthoredMcpServers,
} from "./mcp-servers.js";

const TOKEN = "${{ paseo.connections.github.token }}";

function refusal(servers: AuthoredMcpServers): () => void {
  return () => validateMcpServers(servers, "mcp_servers");
}

describe("MCP server validation", () => {
  it("accepts remote, local and stdio servers", () => {
    const servers = McpServersSchema.parse({
      github: {
        type: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { Authorization: `Bearer ${TOKEN}` },
        allow_tools: ["get_issue"],
      },
      local: { type: "sse", url: "http://localhost:4000/sse" },
      files: { type: "stdio", command: "npx", args: ["-y", "server"], env: { ROOT: "/repo" } },
    });
    expect(refusal(servers)).not.toThrow();
  });

  it.each<[string, AuthoredMcpServers, RegExp]>([
    ["Hub's name", { hub: { type: "http", url: "https://a.test" } }, /Hub's own tools/u],
    ["plain http", { a: { type: "http", url: "http://a.test" } }, /https/u],
    ["a password in the url", { a: { type: "http", url: "https://u:p@a.test" } }, /password/u],
    [
      "an expression in the url",
      { a: { type: "http", url: "https://${{ paseo.context }}" } },
      /literal/u,
    ],
    [
      "a pasted key",
      { a: { type: "http", url: "https://a.test", headers: { "X-Api-Key": "abc" } } },
      /credential/u,
    ],
    [
      "a pasted variable",
      { a: { type: "stdio", command: "x", env: { GITHUB_TOKEN: "abc" } } },
      /credential/u,
    ],
    [
      "event data in a header",
      { a: { type: "http", url: "https://a.test", headers: { A: "${{ paseo.context }}" } } },
      /interpolation/u,
    ],
    [
      "an expression in an argument",
      { a: { type: "stdio", command: "x", args: ["${{ paseo.prompt }}"] } },
      /literal/u,
    ],
  ])("refuses %s", (_label, servers, message) => {
    expect(refusal(servers)).toThrow(message);
  });
});

describe("MCP server launch", () => {
  const servers: AuthoredMcpServers = {
    github: {
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: `Bearer ${TOKEN}`, "X-Plain": "yes" },
    },
    files: { type: "stdio", command: "serve", env: { GH_TOKEN: TOKEN } },
  };

  it("names each secret and the host a header goes to", () => {
    expect(mcpSecretTemplates(servers)).toEqual([
      {
        template: `Bearer ${TOKEN}`,
        url: new URL("https://api.githubcopilot.com/mcp/"),
        path: "mcp_servers.github.headers.Authorization",
      },
      { template: TOKEN, path: "mcp_servers.files.env.GH_TOKEN" },
    ]);
  });

  it("takes a stored key in an https header and nowhere else", () => {
    const key = "${{ paseo.keys.tracker }}";
    const remote = (url: string) => ({
      tracker: { type: "http" as const, url, headers: { Authorization: `Bearer ${key}` } },
    });
    expect(() => validateMcpServers(remote("https://tracker.example.com/mcp"), "s")).not.toThrow();
    expect(() => validateMcpServers(remote("http://localhost:3000/mcp"), "s")).toThrow("https");
    expect(() =>
      validateMcpServers(
        { files: { type: "stdio", command: "serve", env: { API_TOKEN: key } } },
        "s",
      ),
    ).toThrow("unsupported interpolation");
    expect(() => validateConnectionTemplate(key, "step env.A")).toThrow(
      "unsupported interpolation",
    );
  });

  it("builds the daemon's servers from the resolved values", () => {
    const resolved = new Map([
      ["mcp_servers.github.headers.Authorization", "Bearer secret"],
      ["mcp_servers.files.env.GH_TOKEN", "secret"],
    ]);
    expect(mcpServerConfigs(servers, resolved)).toEqual({
      github: {
        type: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { Authorization: "Bearer secret", "X-Plain": "yes" },
      },
      files: { type: "stdio", command: "serve", env: { GH_TOKEN: "secret" } },
    });
  });
});
