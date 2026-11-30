import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import {
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../../../../test-utils/local-server.js";
import { openSlackSocket, SlackSocketConnectionError } from "./connection.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

it("does not follow a redirect from apps.connections.open", async () => {
  const trap = await startLocalServer(respondOk);
  const slack = await startLocalServer(respondRedirect(`${trap.url}/stolen`));
  servers.push(trap, slack);

  await assert.rejects(
    openSlackSocket({ appToken: "xapp-secret", apiUrl: `${slack.url}/api/apps.connections.open` }),
    (error: unknown) =>
      error instanceof SlackSocketConnectionError && error.code === "connection_failed",
  );

  assert.equal(slack.requests.length, 1);
  assert.equal(trap.requests.length, 0);
});
