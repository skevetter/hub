import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { SlackConnectionRecord } from "../../db/types.js";
import { SlackPickerService } from "./picker-service.js";
import { SlackPickerCooldown } from "./picker-cooldown.js";

const installation: SlackConnectionRecord = {
  id: "connection",
  organizationId: "org",
  slug: "workspace",
  teamId: "T1",
  teamName: "Stored",
  botUserId: "bot",
  botAccessToken: "fake-token",
  scopes: ["channels:read"],
  providerApplicationId: "app",
};
const json = (body: unknown) => new Response(JSON.stringify(body));
const channel = {
  id: "C1",
  name: "general",
  is_channel: true,
  is_group: false,
  is_private: false,
  is_im: false,
  is_mpim: false,
  is_archived: false,
};
const page = (channels: unknown[], cursor = "") =>
  json({ ok: true, channels, response_metadata: { next_cursor: cursor } });

function spyOnConsole() {
  return (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
}
function tokenOutcomes(
  token: string,
): Array<(input: Parameters<typeof fetch>[0]) => Promise<Response>> {
  return [
    async (input) =>
      typeof input === "string" && input.includes("team.info")
        ? json({ ok: true, team: { id: "T1", name: "Fresh" } })
        : page([channel], "next"),
    async () => json({ ok: false, error: `token_revoked ${token}` }),
    async () => new Response(null, { status: 500 }),
    async () => {
      throw new Error(`socket closed for ${token}`);
    },
  ];
}
function mapKeys(service: SlackPickerService, name: "cache" | "pending"): string {
  const value: unknown = Reflect.get(service, name);
  return value instanceof Map ? JSON.stringify([...value.keys()]) : "";
}
function expectTokenOnlyInHeader(fetcher: ReturnType<typeof vi.fn<typeof fetch>>, token: string) {
  for (const [input, init] of fetcher.mock.calls) {
    if (typeof input !== "string") throw new Error("expected URL string");
    expect(input).not.toContain(token);
    expect(JSON.stringify(init?.body ?? null)).not.toContain(token);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
  }
}

describe("Slack picker", () => {
  it("never caches channels and clears immediate revocation", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel]))
      .mockResolvedValueOnce(json({ ok: false, error: "token_revoked" }));
    const service = new SlackPickerService({ fetch: fetcher });
    expect((await service.choices(installation)).channels).toEqual([{ id: "C1", name: "general" }]);
    expect(await service.choices(installation)).toMatchObject({
      channels: [],
      availability: "unauthorized",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["missing_scope", "missing_scope"],
    ["team_access_not_granted", "unauthorized"],
    ["access_denied", "unauthorized"],
    ["ekm_access_denied", "unauthorized"],
    ["no_permission", "unauthorized"],
    ["not_allowed_token_type", "unauthorized"],
    ["enterprise_is_restricted", "unauthorized"],
    ["org_login_required", "unauthorized"],
    ["unknown_error", "unavailable"],
  ])("clears earlier pages for %s", async (error, availability) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(json({ ok: false, error }));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(result.channels).toEqual([]);
    expect(result.availability).toBe(availability);
    expect(result.partial).toBe(false);
    if (error !== "missing_scope") expect(JSON.stringify(result)).not.toContain(error);
  });
  it.each([["true"], [1], [{}]])(
    "rejects a Slack response whose ok is %j even with valid channels",
    async (ok) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ ok, channels: [channel] }));
      expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
        availability: "unavailable",
        channels: [],
        partial: false,
      });
    },
  );
  it.each([
    ["a transient Slack error", json({ ok: false, error: "internal_error" }), "unavailable"],
    ["HTTP 429", new Response(null, { status: 429 }), "rate_limited"],
  ])("keeps earlier pages on a later page with %s", async (_label, later, availability) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(later);
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability,
      channels: [{ id: "C1", name: "general" }],
      partial: true,
    });
  });
  it("clears earlier pages on a later non-auth HTTP 4xx", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      channels: [],
      partial: false,
    });
  });
  it("clears earlier pages when a later page is malformed", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(json({ ok: true, channels: null }));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      channels: [],
      partial: false,
    });
  });
  it("keeps earlier pages when the body of a later page times out", async () => {
    const stalled = new ReadableStream({
      start: (controller) => controller.error(new DOMException("timed out", "TimeoutError")),
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(new Response(stalled));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      channels: [{ id: "C1", name: "general" }],
      partial: true,
    });
  });
  it("clears earlier pages when a later page is not JSON", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(new Response("<html>"));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      channels: [],
      partial: false,
    });
  });
  it.each([123, ["not_ok"], { toString: 1 }, null])(
    "treats a non-string Slack error %j as unknown and clears earlier pages",
    async (error) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(page([channel], "next"))
        .mockResolvedValueOnce(json({ ok: false, error }));
      expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
        availability: "unavailable",
        channels: [],
        partial: false,
      });
    },
  );
  it.each([
    ["missing", undefined],
    ["a string", "false"],
    ["null", null],
    ["a number", 0],
  ])("does not read an error from a later page whose ok is %s", async (_label, ok) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(json({ ok, error: "internal_error" }));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      channels: [],
      partial: false,
    });
  });
  it.each([
    ["a numeric cursor", { next_cursor: 123 }],
    ["metadata that is not an object", "next"],
    ["metadata that is null", null],
  ])("marks the list partial for %s", async (_label, metadata) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ ok: true, channels: [channel], response_metadata: metadata }));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "available",
      channels: [{ id: "C1", name: "general" }],
      partial: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["missing metadata", { ok: true, channels: [channel] }],
    ["an empty cursor", { ok: true, channels: [channel], response_metadata: { next_cursor: "" } }],
    ["a null cursor", { ok: true, channels: [channel], response_metadata: { next_cursor: null } }],
    ["empty metadata", { ok: true, channels: [channel], response_metadata: {} }],
  ])("treats %s as the end of the list", async (_label, body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(body));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "available",
      channels: [{ id: "C1", name: "general" }],
      partial: false,
    });
  });
  it("clears channels on immediate scope reduction", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel]))
      .mockResolvedValueOnce(json({ ok: false, error: "missing_scope" }));
    const service = new SlackPickerService({ fetch: fetcher });
    expect((await service.choices(installation)).channels).toHaveLength(1);
    expect(await service.choices(installation)).toMatchObject({
      availability: "missing_scope",
      channels: [],
    });
  });
  it("follows empty pages and stops at five pages", async () => {
    let index = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => page([], `cursor${++index}`));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(result.partial).toBe(true);
    expect(JSON.stringify(result)).not.toContain("cursor");
  });
  it("sends no cursor first, then exactly the cursor Slack returned", async () => {
    const cursors = ["dXNlcjpVMDYx+Nk/ZU=", "bmV4dDpUMjM0="];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], cursors[0]))
      .mockResolvedValueOnce(page([{ ...channel, id: "C2", name: "random" }], cursors[1]))
      .mockResolvedValueOnce(page([{ ...channel, id: "C3", name: "dev" }]));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    const urls = fetcher.mock.calls.map(([input]) => {
      if (typeof input !== "string") throw new Error("expected URL string");
      return input;
    });
    expect(urls.map((url) => new URL(url).searchParams.get("cursor"))).toEqual([
      null,
      cursors[0],
      cursors[1],
    ]);
    expect(urls[1]).toContain("cursor=dXNlcjpVMDYx%2BNk%2FZU%3D");
    expect(result.channels.map((entry) => entry.id)).toEqual(["C1", "C2", "C3"]);
    expect(result.partial).toBe(false);
  });
  it.each([[[]], [["chat:write", "commands"]]])(
    "makes no Slack request for a grant without a discovery scope (%j)",
    async (scopes) => {
      const fetcher = vi.fn<typeof fetch>();
      const result = await new SlackPickerService({ fetch: fetcher }).choices({
        ...installation,
        scopes,
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        availability: "missing_scope",
        channels: [],
        publicChannels: false,
        privateChannels: false,
        partial: false,
      });
    },
  );
  it("stops after a cursor repeats from an earlier page, not only the last one", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([], "A"))
      .mockResolvedValueOnce(page([], "B"))
      .mockResolvedValueOnce(page([], "A"));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(result.partial).toBe(true);
  });
  it("caps the combined list at 1000 when a later page crosses it", async () => {
    const batch = (from: number) =>
      Array.from({ length: 600 }, (_, index) => ({
        ...channel,
        id: `C${from + index}`,
        name: `channel-${from + index}`,
      }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(batch(1), "page-two"))
      .mockResolvedValueOnce(page(batch(601), "page-three"))
      .mockResolvedValueOnce(page(batch(1201)));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(result.channels).toHaveLength(1000);
    expect(result.channels.at(-1)).toEqual({ id: "C1000", name: "channel-1000" });
    expect(result.partial).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("stops after seeing the same cursor twice", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page([], "same"));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.partial).toBe(true);
  });
  it.each([
    [["channels:read"], "public_channel"],
    [["channels:read", "groups:read"], "public_channel,private_channel"],
    [["groups:read"], "private_channel"],
  ])("uses the fixed Slack endpoint and granted conversation types", async (scopes, expected) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page([]));
    await new SlackPickerService({ fetch: fetcher }).choices({ ...installation, scopes });
    const input = fetcher.mock.calls[0]?.[0];
    if (typeof input !== "string") throw new Error("expected URL string");
    const url = new URL(input);
    expect(url.origin).toBe("https://slack.com");
    expect(url.pathname).toBe("/api/conversations.list");
    expect(url.searchParams.get("types")).toBe(expected);
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
  it("does not block channels when team metadata is rate limited", async () => {
    let now = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel]))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "600" } }))
      .mockResolvedValueOnce(page([channel]));
    const service = new SlackPickerService({ fetch: fetcher, now: () => now });
    const scoped = { ...installation, scopes: ["channels:read", "team:read"] };
    expect((await service.choices(scoped)).channels).toHaveLength(1);
    now = 300_001;
    expect((await service.choices(scoped)).channels).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it("retains a partial page on explicit transient failure", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await new SlackPickerService({ fetch: fetcher }).choices(installation)).toMatchObject({
      availability: "unavailable",
      partial: true,
      channels: [{ id: "C1", name: "general" }],
    });
  });
  it("accepts only unambiguous scoped channels and private bot memberships", async () => {
    const modern = { ...channel, id: "C2", name: "private", is_private: true, is_member: true };
    const legacy = { ...modern, id: "G1", name: "legacy", is_channel: false, is_group: true };
    const fixtures = [
      channel,
      modern,
      legacy,
      { ...modern, id: "D1" },
      { ...modern, id: "X1" },
      { ...legacy, is_private: false },
      { ...modern, is_im: true },
      { ...modern, is_im: undefined },
      { ...modern, is_member: false },
      { ...channel, is_channel: false },
      { ...channel, is_private: undefined },
    ];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page(fixtures));
    const service = new SlackPickerService({ fetch: fetcher });
    expect(
      (await service.choices({ ...installation, scopes: ["channels:read", "groups:read"] }))
        .channels,
    ).toEqual([
      { id: "C1", name: "general" },
      { id: "C2", name: "private" },
      { id: "G1", name: "legacy" },
    ]);
    expect((await service.choices(installation)).channels).toEqual([{ id: "C1", name: "general" }]);
    expect((await service.choices({ ...installation, scopes: ["groups:read"] })).channels).toEqual([
      { id: "C2", name: "private" },
      { id: "G1", name: "legacy" },
    ]);
  });
  it("drops each otherwise valid channel that is archived, a group DM or malformed", async () => {
    const ineligible = [
      { ...channel, id: "C2", is_archived: true },
      { ...channel, id: "C3", is_mpim: true },
      { ...channel, id: "c4" },
      { ...channel, id: "C 5" },
      { ...channel, id: "C6", name: "" },
      { ...channel, id: "C7", name: "x".repeat(201) },
      { ...channel, id: "C8", name: 8 },
    ];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => page([channel, ...ineligible]));
    expect(
      (await new SlackPickerService({ fetch: fetcher }).choices(installation)).channels,
    ).toEqual([{ id: "C1", name: "general" }]);
  });
  it("asks Slack for at most 200 non-archived conversations a page", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page([]));
    await new SlackPickerService({ fetch: fetcher }).choices(installation);
    const input = fetcher.mock.calls[0]?.[0];
    if (typeof input !== "string") throw new Error("expected URL string");
    const params = new URL(input).searchParams;
    expect(params.get("limit")).toBe("200");
    expect(params.get("exclude_archived")).toBe("true");
  });
  it.each([
    ["more than 1000 channels on one page", 1001, ""],
    ["exactly 1000 channels and a next cursor", 1000, "next"],
  ])("stops at 1000 channels for %s", async (_label, count, cursor) => {
    const many = Array.from({ length: count }, (_, index) => ({
      ...channel,
      id: `C${index + 1}`,
      name: `channel-${index + 1}`,
    }));
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page(many, cursor));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(result.channels).toHaveLength(1000);
    expect(result.channels.at(-1)).toEqual({ id: "C1000", name: "channel-1000" });
    expect(result.partial).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("keeps the bot token to the authorization header across success and failure", async () => {
    const token = "xoxb-sentinel-0123456789";
    const granted = {
      ...installation,
      botAccessToken: token,
      scopes: ["channels:read", "team:read"],
    };
    const logs = spyOnConsole();
    try {
      for (const [index, outcome] of tokenOutcomes(token).entries()) {
        const fetcher = vi.fn<typeof fetch>().mockImplementation(outcome);
        const service = new SlackPickerService({ fetch: fetcher });
        const running = service.choices(granted);
        expect(mapKeys(service, "pending")).toMatch(/^\["[0-9a-f]{64}"\]$/);
        const result = await running;
        expect(JSON.stringify(result)).not.toContain(token);
        expect(mapKeys(service, "pending")).not.toContain(token);
        expect(mapKeys(service, "cache")).not.toContain(token);
        if (index === 0) expect(mapKeys(service, "cache")).toMatch(/^\["[0-9a-f]{64}"\]$/);
        expectTokenOnlyInHeader(fetcher, token);
      }
      expect(
        inspect(
          logs.flatMap((log) => log.mock.calls),
          { depth: 10 },
        ),
      ).not.toContain(token);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
  it("caches verified same-team labels but fetches channels each time", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel]))
      .mockResolvedValueOnce(json({ ok: true, team: { id: "T1", name: "Fresh" } }))
      .mockResolvedValueOnce(page([]));
    const service = new SlackPickerService({ fetch: fetcher });
    const scoped = { ...installation, scopes: ["channels:read", "team:read"] };
    expect((await service.choices(scoped)).workspace.name).toBe("Fresh");
    expect(await service.choices(scoped)).toMatchObject({
      workspace: { name: "Fresh" },
      channels: [],
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each(["missing_scope", "unavailable", "ratelimited"])(
    "keeps channels on team metadata %s",
    async (error) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(page([channel]))
        .mockResolvedValueOnce(json({ ok: false, error }));
      const result = await new SlackPickerService({ fetch: fetcher }).choices({
        ...installation,
        scopes: ["channels:read", "team:read"],
      });
      expect(result).toMatchObject({
        availability: "available",
        workspace: { name: "Stored" },
        channels: [{ id: "C1", name: "general" }],
      });
    },
  );
  it("discards channel pages if team metadata reports revoked authorization", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel]))
      .mockResolvedValueOnce(json({ ok: false, error: "token_revoked" }));
    expect(
      await new SlackPickerService({ fetch: fetcher }).choices({
        ...installation,
        scopes: ["channels:read", "team:read"],
      }),
    ).toMatchObject({ availability: "unauthorized", channels: [] });
  });
  it("shares cooldown across credential and scope changes", async () => {
    let now = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }))
      .mockResolvedValueOnce(page([]));
    const service = new SlackPickerService({ fetch: fetcher, now: () => now });
    expect((await service.choices(installation)).availability).toBe("rate_limited");
    expect(
      (
        await service.choices({
          ...installation,
          id: "new",
          botAccessToken: "other",
          teamName: "Changed",
          scopes: ["groups:read"],
        })
      ).availability,
    ).toBe("rate_limited");
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect((await service.choices(installation)).availability).toBe("available");
  });
  it("honors a legacy app cooldown after reconnect assigns an app", async () => {
    let now = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }))
      .mockResolvedValueOnce(page([]));
    const service = new SlackPickerService({ fetch: fetcher, now: () => now });
    expect(
      (await service.choices({ ...installation, providerApplicationId: null })).availability,
    ).toBe("rate_limited");
    expect((await service.choices(installation)).availability).toBe("rate_limited");
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect((await service.choices(installation)).availability).toBe("available");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("keeps known apps and methods independent without a legacy wait", () => {
    const cooldown = new SlackPickerCooldown(() => 0);
    const first = cooldown.acquire(installation, "conversations.list");
    first?.wait(10_000);
    first?.release();
    expect(
      cooldown.acquire({ ...installation, providerApplicationId: "other" }, "conversations.list"),
    ).toBeDefined();
    expect(cooldown.acquire(installation, "team.info")).toBeDefined();
    expect(cooldown.acquire(installation, "conversations.list")).toBeUndefined();
  });
  it("reserves cooldown capacity before requests without evicting active waits", () => {
    let now = 0;
    const cooldown = new SlackPickerCooldown(() => now);
    for (let i = 0; i < 100; i++) {
      const permit = cooldown.acquire({ ...installation, teamId: `T${i}` }, "conversations.list");
      expect(permit).toBeDefined();
      permit?.wait(1000);
      permit?.release();
    }
    expect(
      cooldown.acquire({ ...installation, teamId: "overflow" }, "conversations.list"),
    ).toBeUndefined();
    expect(
      cooldown.acquire(
        { ...installation, teamId: "T0", botAccessToken: "other" },
        "conversations.list",
      ),
    ).toBeUndefined();
    expect(cooldown.acquire({ ...installation, teamId: "overflow" }, "team.info")).toBeDefined();
    now = 1000;
    expect(
      cooldown.acquire({ ...installation, teamId: "overflow" }, "conversations.list"),
    ).toBeDefined();
  });
  it("reserves capacity even for requests that have not returned", () => {
    const cooldown = new SlackPickerCooldown(() => 0);
    for (let i = 0; i < 100; i++)
      expect(
        cooldown.acquire({ ...installation, teamId: `T${i}` }, "conversations.list"),
      ).toBeDefined();
    expect(
      cooldown.acquire({ ...installation, teamId: "overflow" }, "conversations.list"),
    ).toBeUndefined();
  });
  it("coalesces identical concurrent loads and bounds distinct loads", async () => {
    const releases: ((response: Response) => void)[] = [];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          releases.push(resolve);
        }),
    );
    const service = new SlackPickerService({ fetch: fetcher });
    const promises = Array.from({ length: 32 }, (_, i) =>
      service.choices({ ...installation, id: String(i) }),
    );
    const duplicate = service.choices({ ...installation, id: "0" });
    expect((await service.choices({ ...installation, id: "overflow" })).availability).toBe(
      "unavailable",
    );
    expect(fetcher).toHaveBeenCalledTimes(32);
    for (const release of releases) release(page([]));
    expect((await duplicate).availability).toBe("available");
    expect(
      (await Promise.all(promises)).every((result) => result.availability === "available"),
    ).toBe(true);
  });
});
