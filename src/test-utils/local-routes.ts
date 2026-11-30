import type { LocalHandler } from "./local-server.js";

export function respondByPath(routes: Record<string, LocalHandler>): LocalHandler {
  return (request, response) => {
    const handler = routes[new URL(request.url ?? "/", "http://local.test").pathname];
    if (handler === undefined) {
      response.writeHead(404).end();
      return;
    }
    handler(request, response);
  };
}

export function respondJson(value: unknown): LocalHandler {
  return (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
}
