import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import type * as CryptoModule from "node:crypto";
import { describe, it, vi } from "vitest";
import {
  deriveSigningSecret,
  readSignatureClaim,
  readWebhookSigningSettings,
  verifySignature,
} from "./webhook-signatures.js";

const github = { profile: "github_sha256", header: null, prefix: null } as const;

function githubClaim(header: string | null) {
  const headers = new Headers();
  if (header !== null) headers.set("x-hub-signature-256", header);
  return readSignatureClaim(github, headers, new Date());
}

function proofClaim(proof: Buffer) {
  const claim = githubClaim(`sha256=${proof.toString("hex")}`);
  assert.ok(claim);
  return claim;
}

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof CryptoModule>();
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) };
});

describe("GitHub SHA-256 primitives", () => {
  it("matches the GitHub HMAC vector and refuses invalid digests", () => {
    const secret = "It's a Secret to Everybody";
    const raw = Buffer.from("Hello, World!");
    const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    const parsed = githubClaim(header);
    assert.ok(parsed);
    assert.equal(verifySignature(parsed, raw, secret), "current");
    assert.equal(verifySignature(parsed, raw, "other", secret), "previous");
    assert.equal(verifySignature(parsed, Buffer.from("Hello, World?"), secret), undefined);
    assert.equal(verifySignature(parsed, raw, "wrong"), undefined);
    // `Headers` trims the ends of a value, so only a broken digest is refused.
    for (const invalid of [
      null,
      header.toUpperCase(),
      header.slice(0, -1),
      header + "g",
      header.slice(0, -1) + "g",
      header + ", " + header,
      header.replace("a", "A"),
    ]) {
      assert.equal(githubClaim(invalid), undefined);
    }
  });

  it("compares both bounded candidates with the timing-safe primitive", () => {
    const claim = githubClaim(
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
    assert.ok(claim);
    const compare = vi.mocked(timingSafeEqual);
    compare.mockClear();
    const body = Buffer.from("Hello, World!");
    assert.equal(verifySignature(claim, body, "It's a Secret to Everybody"), "current");
    assert.equal(compare.mock.calls.length, 2);
    assert.ok(
      compare.mock.calls.every(
        ([actual, provided]) => actual.byteLength === 32 && provided.byteLength === 32,
      ),
    );
  });

  it("requires both sources of derivation material and binds every identity component", () => {
    const master = Buffer.alloc(32, 1);
    const salt = Buffer.alloc(32, 2).toString("base64url");
    const options = {
      master,
      masterKeyId: "master",
      salt,
      organizationId: "organization",
      apiKeyId: "api-key",
      versionId: "version",
    };
    const original = deriveSigningSecret(options);
    assert.match(original, /^paseo_whsec_[A-Za-z0-9_-]{43}$/u);
    for (const changed of [
      deriveSigningSecret({ ...options, master: Buffer.alloc(32, 3) }),
      deriveSigningSecret({ ...options, salt: Buffer.alloc(32, 3).toString("base64url") }),
      deriveSigningSecret({ ...options, organizationId: "another" }),
      deriveSigningSecret({ ...options, apiKeyId: "another" }),
      deriveSigningSecret({ ...options, versionId: "another" }),
    ])
      assert.notEqual(changed, original);
    assert.throws(() => deriveSigningSecret({ ...options, master: Buffer.alloc(0) }));
    assert.throws(() => deriveSigningSecret({ ...options, salt: "" }));
  });

  it("derives noninterchangeable proofs from equal master bytes under different IDs", () => {
    const master = Buffer.alloc(32, 1);
    const salt = Buffer.alloc(32, 2).toString("base64url");
    const material = {
      master,
      salt,
      organizationId: "organization",
      apiKeyId: "api-key",
      versionId: "version",
    };
    const first = deriveSigningSecret({ ...material, masterKeyId: "current" });
    const second = deriveSigningSecret({ ...material, masterKeyId: "replacement" });
    const body = Buffer.from('{"message":"key ID binding"}');
    const firstProof = createHmac("sha256", first).update(body).digest();
    const secondProof = createHmac("sha256", second).update(body).digest();
    assert.notDeepEqual(firstProof, secondProof);
    assert.equal(verifySignature(proofClaim(firstProof), body, first), "current");
    assert.equal(verifySignature(proofClaim(secondProof), body, second), "current");
    assert.equal(verifySignature(proofClaim(firstProof), body, second), undefined);
    assert.equal(verifySignature(proofClaim(secondProof), body, first), undefined);
  });

  it("defaults signing off and validates configuration with fixed errors", () => {
    const defaults = readWebhookSigningSettings({});
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.githubEnabled, false);
    assert.equal(defaults.organizationIds.size, 0);
    assert.throws(
      () => readWebhookSigningSettings({ PASEO_HUB_WEBHOOK_GITHUB_SIGNATURES_ENABLED: "true" }),
      /requires/u,
    );
    assert.throws(
      () => readWebhookSigningSettings({ PASEO_HUB_WEBHOOK_HMAC_ENABLED: "true" }),
      /ACTIVE_KEY_ID/u,
    );
    assert.throws(
      () =>
        readWebhookSigningSettings({ PASEO_HUB_WEBHOOK_HMAC_ORGANIZATION_IDS: '["org","org"]' }),
      /distinct/u,
    );
    assert.throws(
      () =>
        readWebhookSigningSettings({ PASEO_HUB_WEBHOOK_HMAC_KEYRING: "sentinel-keyring-secret" }),
      (error) => {
        assert.doesNotMatch(String(error), /sentinel-keyring-secret/u);
        return true;
      },
    );
  });
});
