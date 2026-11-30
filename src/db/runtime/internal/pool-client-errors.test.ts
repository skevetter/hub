import assert from "node:assert/strict";
import { Client } from "pg";
import { describe, it } from "vitest";
import { createPool, type PostgresPool } from "./pool.js";

const unreachable = "postgresql://unused:unused@127.0.0.1:1/unused";

function fakeClient() {
  const released: unknown[] = [];
  const client = Object.assign(new Client(), {
    release: (destroy?: Error | boolean) => {
      released.push(destroy);
    },
  });
  return { client, released };
}

function checkOut(pool: PostgresPool) {
  const checkedOut = fakeClient();
  pool.emit("connect", checkedOut.client);
  pool.emit("acquire", checkedOut.client);
  return checkedOut;
}

describe("errors on checked-out PostgreSQL clients", () => {
  it("does not throw and closes the client on release", async () => {
    const pool = createPool(unreachable);
    const { client, released } = checkOut(pool);

    assert.doesNotThrow(() => {
      client.emit("error", new Error("Connection terminated unexpectedly"));
    });
    pool.releaseClient(client);

    assert.deepEqual(released, [true]);
    await pool.end();
  });

  it("tells a dropped connection from a client closed for another reason", async () => {
    const pool = createPool(unreachable);
    const { client } = checkOut(pool);

    pool.discard(client);
    assert.equal(pool.wasDropped(client), false);
    client.emit("error", new Error("Connection terminated unexpectedly"));

    assert.equal(pool.wasDropped(client), true);
    await pool.end();
  });

  it("keeps a client that never failed", async () => {
    const pool = createPool(unreachable);
    const { client, released } = checkOut(pool);

    pool.releaseClient(client);

    assert.deepEqual(released, [false]);
    await pool.end();
  });

  it("leaves errors on idle clients to the pool", async () => {
    const pool = createPool(unreachable);
    const { client, released } = checkOut(pool);
    pool.emit("release", undefined, client);

    assert.doesNotThrow(() => {
      client.emit("error", new Error("Connection terminated unexpectedly"));
    });
    pool.emit("acquire", client);
    pool.releaseClient(client);

    assert.deepEqual(released, [false]);
    await pool.end();
  });
});
