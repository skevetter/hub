import assert from "node:assert/strict";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

export interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface LocalServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export type LocalHandler = (request: IncomingMessage, response: ServerResponse) => void;

export async function startLocalServer(handle: LocalHandler): Promise<LocalServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      handle(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const respondOk: LocalHandler = (_request, response) => {
  response.writeHead(200, { "content-type": "application/json" }).end("{}");
};

export function respondRedirect(location: string, status = 302): LocalHandler {
  return (_request, response) => {
    response.writeHead(status, { location }).end();
  };
}

// Sends requests for a fixed Slack URL to a local server instead.
export function fetchVia(baseUrl: string): typeof fetch {
  return (input, init) => {
    const original = new URL(input instanceof Request ? input.url : input);
    return fetch(`${baseUrl}${original.pathname}${original.search}`, init);
  };
}
