import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { describe, it } from "vitest";
import { createLogger } from "../logger.js";
import {
  classifyFailure,
  parseRetryAfterMs,
  retryAdvice,
  UpstreamFailure,
  failureWasReported,
  reportFailure,
  respondWithFailure,
  runWithFailureTracking,
} from "./index.js";

class CaptureStream extends Writable {
  chunks: string[] = [];
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: () => void): void {
    this.chunks.push(chunk.toString());
    done();
  }
  text(): string {
    return this.chunks.join("");
  }
}

describe("failure boundary", () => {
  it("classifies stable cross-bundle error properties", () => {
    assert.equal(
      classifyFailure(Object.assign(new Error("unreachable"), { code: "unreachable" })),
      "network",
    );
    assert.equal(
      classifyFailure(Object.assign(new Error("limited"), { reason: "rateLimited" })),
      "rateLimited",
    );
    assert.equal(classifyFailure(new Error("boom"), 503), "internal");
    assert.equal(
      classifyFailure(
        Object.assign(new Error("unauthenticated"), { status: 401, code: "unauthenticated" }),
      ),
      "authentication",
    );
    assert.equal(classifyFailure(Object.assign(new Error("missing"), { status: 404 })), "notFound");
  });

  it.each([
    [401, "authentication", false],
    [403, "forbidden", false],
    [408, "timeout", true],
    [425, "upstreamUnavailable", true],
  ] as const)("classifies HTTP %d for retries", (status, kind, retryable) => {
    assert.equal(classifyFailure({ status }), kind);
    assert.equal(retryAdvice({ status }).retryable, retryable);
  });

  it.each([
    ["3600", 3_600_000],
    ["Wed, 05 Aug 2026 12:02:00 GMT", 120_000],
    ["Wed, 05 Aug 2026 12:00:00 GMT", undefined],
    ["Wed, 05 Aug 2026 11:59:00 GMT", undefined],
    ["0", 0],
    ["  0  ", 0],
    [" \t20\t ", 20_000],
    ["\u00a020\u00a0", undefined],
    ["20\n", undefined],
    ["0x20", undefined],
    ["1e3", undefined],
    ["1.5", undefined],
    ["-5", undefined],
    ["", undefined],
    ["05/11/2099", undefined],
    ["Wed, 05 Aug 2026 14:00:00 GMT\n", undefined],
    ["Wednesday, 05-Aug-26 14:00:00 GMT", 7_200_000],
    ["Wed Aug  5 14:00:00 2026", 7_200_000],
    ["Wed, 05-Aug-26 14:00:00 GMT", undefined],
    ["Wednesdax, 05-Aug-26 14:00:00 GMT", undefined],
    ["Thursday, 05-Aug-26 14:00:00 GMT", undefined],
    ["Wednesday, 05-Ago-26 14:00:00 GMT", undefined],
    ["Wednesday Aug  5 14:00:00 2026", undefined],
    ["Thu Aug  5 14:00:00 2026", undefined],
    ["Wed Aug 5 14:00:00 2026", undefined],
    ["Wed, 31 Feb 2060 12:00:00 GMT", undefined],
    ["1".repeat(400), Number.MAX_SAFE_INTEGER],
    ["-1", undefined],
    ["Infinity", undefined],
    ["no date", undefined],
    [null, undefined],
  ])("parses Retry-After %s", (value, expected) => {
    assert.equal(parseRetryAfterMs(value, Date.parse("2026-08-05T12:00:00Z")), expected);
  });

  it("trims long runs of optional whitespace in linear time", () => {
    const now = Date.parse("2026-08-05T12:00:00Z");
    const started = performance.now();
    assert.equal(parseRetryAfterMs(`${" ".repeat(500_000)}20${"\t".repeat(500_000)}`, now), 20_000);
    assert.equal(parseRetryAfterMs(`x${" ".repeat(500_000)}x`, now), undefined);
    assert.ok(performance.now() - started < 1_000);
  });

  it("resolves RFC 850 years across the exact 50-year boundary", () => {
    const now = Date.parse("2026-08-05T12:00:00Z");
    assert.equal(
      parseRetryAfterMs("Wednesday, 05-Aug-76 12:00:00 GMT", now),
      Date.parse("2076-08-05T12:00:00Z") - now,
    );
    assert.equal(parseRetryAfterMs("Wednesday, 05-Aug-76 12:00:01 GMT", now), undefined);

    const beforeCentury = Date.parse("2099-12-31T23:59:30Z");
    assert.equal(parseRetryAfterMs("Friday, 01-Jan-00 00:00:00 GMT", beforeCentury), 30_000);
  });

  it("tracks whether the active HTTP request already reported a failure", () => {
    const stream = new CaptureStream();
    assert.equal(failureWasReported(), false);
    runWithFailureTracking(() => {
      assert.equal(failureWasReported(), false);
      reportFailure(
        new Error("sign in rejected"),
        { operation: "auth.sign_in", component: "auth" },
        { logger: createLogger(stream), kind: "authentication" },
      );
      assert.equal(failureWasReported(), true);
    });
    assert.equal(failureWasReported(), false);
  });

  it("emits one structured record and returns a correlated safe message", () => {
    const stream = new CaptureStream();
    const logger = createLogger(stream);
    const result = respondWithFailure(
      Object.assign(new Error("connect failed"), { code: "ENOTFOUND" }),
      {
        operation: "provider_application.verify_and_save",
        component: "provider_applications",
        provider: "discord",
      },
      { fallback: "Discord verification failed.", network: "Hub couldn't connect to Discord." },
      { logger, kind: "network" },
    );
    const log = stream.text();
    // The identifier is only useful with an instruction attached to it.
    assert.match(
      result.error.message,
      /^Hub couldn't connect to Discord\. If it happens again, quote reference [\w-]+ when reporting it\.$/u,
    );
    assert.match(log, /"operation":"provider_application\.verify_and_save"/u);
    assert.match(log, /"provider":"discord"/u);
    assert.match(log, /"failureKind":"network"/u);
    assert.match(log, /"err":\{/u);
  });
});

describe("retryAdvice", () => {
  it("uses the provider classification and wait", () => {
    const cause = Object.assign(new Error("HTTP 403"), { status: 403 });
    const error = new UpstreamFailure("Rate limited", "rateLimited", {
      cause,
      retryAfterMs: 120_000,
    });
    assert.equal(error.cause, cause);
    assert.equal(classifyFailure(error), "rateLimited");
    assert.deepEqual(retryAdvice(error), { retryable: true, retryAfterMs: 120_000 });
    assert.deepEqual(retryAdvice(cause), { retryable: false });
  });

  it("retries unknown and transient failures without a provider delay", () => {
    assert.deepEqual(retryAdvice(new Error("unknown")), { retryable: true, retryAfterMs: 0 });
    assert.deepEqual(retryAdvice({ status: 503 }), { retryable: true, retryAfterMs: 0 });
  });
});
