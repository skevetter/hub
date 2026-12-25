import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { describe, it } from "vitest";
import { z } from "zod";

import { reportFailure } from "./failures/index.js";
import { createLogger, errorForLog, redact } from "./logger.js";

class CaptureStream extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

describe("logger redaction", () => {
  it("preserves only fixed public webhook codes while retaining credential and nested-code redaction", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    logger.info({
      operation: "webhook.received",
      code: "invalid_input",
      body: "fake-payload-secret",
      headers: { authorization: "fake-key-secret" },
      nested: { code: "fake-nested-secret" },
    });
    logger.info({ operation: "webhook.received", code: "fake-code-secret" });
    logger.info({ operation: "webhook.received", code: null });
    logger.info({ operation: "other.operation", code: "invalid_input" });
    const records = stream
      .text()
      .trim()
      .split("\n")
      .map((line) => logRecordSchema.parse(JSON.parse(line)));
    assert.equal(records[0]?.["code"], "invalid_input");
    assert.equal(records[1]?.["code"], "[Redacted]");
    assert.equal(records[2]?.["code"], null);
    assert.equal(records[3]?.["code"], "[Redacted]");
    for (const secret of [
      "fake-payload-secret",
      "fake-key-secret",
      "fake-nested-secret",
      "fake-code-secret",
    ]) {
      assert.equal(stream.text().includes(secret), false);
    }
  });

  it("redacts formatless secrets by provenance while preserving safe error diagnostics", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    const canaries = {
      nested: "random-nested-value-7e57f916",
      query: "random-oauth-code-a11b23c9",
      message: "random-message-secret-450cc318",
      cause: "random-cause-secret-f5ce0613",
      firstLine: "random-stack-first-line-dd102b87",
      stackQuery: "random-stack-query-b79c2a5d",
      explicit: "random-explicit-scrub-3794030d",
    };
    const cause = new Error(`upstream rejected ${canaries.cause}`);
    errorForLog(cause, {
      diagnosticMessage: `upstream rejected ${canaries.cause} ${canaries.explicit}`,
      scrubValues: [canaries.cause],
    });
    const error = new ProviderTransportError(`provider failed with ${canaries.message}`, {
      cause,
    });
    errorForLog(error, {
      diagnosticMessage: `provider failed with ${canaries.message}`,
      scrubValues: [canaries.message],
    });
    Object.assign(error, { code: "ECONNRESET" });
    error.stack = [
      `ProviderTransportError: ${canaries.firstLine}`,
      "    at verifyProvider (/safe/provider-client.js:42:7)",
      `    at https://provider.test/callback?code=${canaries.stackQuery}&state=opaque:1:1`,
      `    at ${canaries.explicit} (/unsafe/path.js:9:3)`,
    ].join("\n");

    reportFailure(
      error,
      {
        operation: "provider.verify",
        component: "provider-applications",
        provider: "discord",
      },
      {
        logger,
        scrubValues: [canaries.explicit],
        diagnostic: {
          credentials: { value: canaries.nested },
          oauth: { code: canaries.query, state: canaries.nested },
          request: {
            url: `https://provider.test/oauth/callback?code=${canaries.query}&state=opaque`,
            headers: { "x-debug": canaries.nested },
          },
        },
      },
    );

    const output = stream.text();
    const record = logRecordSchema.parse(JSON.parse(output));
    const serializedValues = JSON.stringify(allValues(record));
    for (const canary of Object.values(canaries)) {
      assert.equal(output.includes(canary), false, `serialized log leaked ${canary}`);
      assert.equal(serializedValues.includes(canary), false, `nested record leaked ${canary}`);
    }
    assert.equal(record["operation"], "provider.verify");
    const diagnostic = logRecordSchema.parse(record["err"]);
    assert.equal(diagnostic["type"], "ProviderTransportError");
    assert.equal(diagnostic["code"], "ECONNRESET");
    assert.equal(diagnostic["message"], "provider failed with [Redacted]");
    assert.equal(
      diagnostic["stack"],
      "    at verifyProvider (/safe/provider-client.js:42:7)\n    at https://provider.test/callback\n    at [Redacted] (/unsafe/path.js:9:3)",
    );
    const serializedCause = logRecordSchema.parse(diagnostic["cause"]);
    assert.equal(serializedCause["type"], "Error");
    assert.equal(serializedCause["message"], "upstream rejected [Redacted] [Redacted]");
  });

  it("does not write token-shaped or secret-keyed values verbatim", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    const githubToken = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const jwt = `${"a".repeat(40)}.${"b".repeat(40)}.${"c".repeat(40)}`;
    const secret = "plain-secret-value";

    logger.info(
      {
        GH_TOKEN: githubToken,
        API_SECRET: "uppercase-secret-key-value",
        jwt,
        secret,
        nested: {
          authHeader: `Bearer ${githubToken}`,
        },
        authored_slug: "worker-one",
      },
      "captured payload",
    );

    const output = stream.text();

    assert.equal(output.includes(githubToken), false);
    assert.equal(output.includes(jwt), false);
    assert.equal(output.includes(secret), false);
    assert.equal(output.includes("uppercase-secret-key-value"), false);
    assert.equal(output.includes("worker-one"), true);
  });

  it("redacts provider credentials from error messages, stacks, and causes", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    const secrets = [
      "xoxb-123456789-secret",
      ["sk", "live", "abcdefghijklmnopqrstuvwxyz"].join("_"),
      "whsec_abcdefghijklmnopqrstuvwxyz",
      "Bot abcdefghijklmnopqrstuvwxyz.abcdef.abcdefghijklmnopqrstuvwxyz",
      "-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----",
    ];
    const cause = new Error(secrets.join(" "));
    logger.error({ err: new Error(`provider failed: ${secrets[0]}`, { cause }) }, "failure");
    const output = stream.text();
    for (const secret of secrets) assert.equal(output.includes(secret), false);
    assert.match(output, /"stack":/u);
    assert.match(output, /"cause":/u);
    assert.match(output, /"type":"Error"/u);
    assert.doesNotMatch(output, /provider failed/u);
  });

  it("keeps an owned diagnostic message when the owner supplies no scrub values", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    const error = errorForLog(new Error("untrusted detail /private/path"), {
      diagnosticMessage: "store is already in use",
    });

    logger.error({ err: error }, "failure");

    const output = stream.text();
    assert.match(output, /"message":"store is already in use"/u);
    assert.doesNotMatch(output, /untrusted detail/u);
  });
});

describe("redact value handling", () => {
  it("redacts by key name, suffix and credential parts, and keeps ordinary values", () => {
    const when = new Date(0);
    const result = logRecordSchema.parse(
      redact({
        password: "p1",
        Client_Secret: "s1",
        apiKey: "k1",
        sessionToken: "t1",
        userCredentialsRef: "c1",
        requestSignature: "sig1",
        message: "m1",
        label: "kept",
        count: 3,
        flag: true,
        nothing: null,
        missing: undefined,
        when,
        stamp_token: when,
      }),
    );

    assert.deepEqual(result, {
      password: "[Redacted]",
      Client_Secret: "[Redacted]",
      apiKey: "[Redacted]",
      sessionToken: "[Redacted]",
      userCredentialsRef: "[Redacted]",
      requestSignature: "[Redacted]",
      message: "[Redacted]",
      label: "kept",
      count: 3,
      flag: true,
      nothing: null,
      missing: undefined,
      when,
      stamp_token: "[Redacted]",
    });
    assert.equal(result["when"], when);
  });

  it("walks arrays and nested objects, and strips URL credentials, query and fragment", () => {
    const result = redact({
      url: "https://user:pw@host.test/path?code=abc#frag",
      href: "not a url",
      text: "see https://user:pw@host.test/x?y=1 now",
      list: ["plain", { token: "x" }, ["https://u:p@h.test/p?q=1#f"]],
      nested: { deeper: { secret: "s", note: "n" } },
    });

    assert.deepEqual(result, {
      url: "https://host.test/path",
      href: "[Redacted]",
      text: "see https://host.test/x now",
      list: ["plain", { token: "[Redacted]" }, ["https://h.test/p"]],
      nested: { deeper: { secret: "[Redacted]", note: "n" } },
    });
  });

  it("keeps code, cause and stack only under an err path", () => {
    const result = redact({
      err: { code: "E1", stack: "s", cause: "c", token: "t", message: "m", nested: { code: "E2" } },
      other: { code: "E1", stack: "s", cause: "c" },
    });

    assert.deepEqual(result, {
      err: {
        code: "E1",
        stack: "s",
        cause: "c",
        token: "[Redacted]",
        message: "[Redacted]",
        nested: { code: "E2" },
      },
      other: { code: "[Redacted]", stack: "[Redacted]", cause: "[Redacted]" },
    });
  });

  it("passes top-level primitives through and scrubs known values in strings", () => {
    assert.equal(redact(5), 5);
    assert.equal(redact(null), null);
    assert.equal(redact(undefined), undefined);
    assert.equal(redact("a secret-x b", { scrubValues: ["secret-x"] }), "a [Redacted] b");
    assert.equal(redact("plain"), "plain");
  });

  it("serializes an Error value without its message and honors the scrub values it owns", () => {
    const plain = new Error("boom secret-x");
    plain.stack = "Error: boom secret-x\n    at f (/a.js:1:1) secret-x";
    assert.deepEqual(redact({ failure: plain }, { scrubValues: ["secret-x"] }), {
      failure: { type: "Error", stack: "    at f (/a.js:1:1) [Redacted]" },
    });

    const owned = errorForLog(new Error("m"), { scrubValues: ["owned-x"] });
    owned.stack = "Error: m\n    at owned-x outer-y (/a.js:1:1)";
    assert.deepEqual(redact({ failure: owned }, { scrubValues: ["outer-y"] }), {
      failure: { type: "Error", stack: "    at [Redacted] outer-y (/a.js:1:1)" },
    });
  });

  it("falls back to the inherited scrub values when an Error owns options without any", () => {
    const owned = errorForLog(new Error("m"), { diagnosticMessage: "owned message" });
    owned.stack = "Error: m\n    at inherited-s (/a.js:1:1)";

    assert.deepEqual(redact({ failure: owned }, { scrubValues: ["inherited-s"] }), {
      failure: {
        type: "Error",
        code: null,
        message: "owned message",
        stack: "    at [Redacted] (/a.js:1:1)",
      },
    });
  });

  it("redacts an Error or an array under a sensitive key before serializing it", () => {
    const failure = new Error("boom");
    failure.stack = "Error: boom\n    at f (/a.js:1:1)";

    assert.deepEqual(
      redact({ token: failure, credentials: ["plain", { note: "n" }], note: "kept" }),
      { token: "[Redacted]", credentials: "[Redacted]", note: "kept" },
    );
  });

  it("serializes Errors inside arrays with the inherited scrub values", () => {
    const failure = new Error("boom");
    failure.stack = "Error: boom\n    at f (/a.js:1:1) secret-x";

    assert.deepEqual(
      redact({ errors: [failure, "secret-x", "kept"] }, { scrubValues: ["secret-x"] }),
      {
        errors: [{ type: "Error", stack: "    at f (/a.js:1:1) [Redacted]" }, "[Redacted]", "kept"],
      },
    );
  });
});

class ProviderTransportError extends Error {}

function allValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(allValues);
  if (typeof value === "object" && value !== null) {
    const values: unknown[] = [];
    for (const [key, item] of Object.entries(value)) {
      values.push(key);
      values.push(...allValues(item));
    }
    return values;
  }
  return [value];
}

const logRecordSchema = z.record(z.string(), z.unknown());
