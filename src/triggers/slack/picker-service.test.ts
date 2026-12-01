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
    "missing_scope",
    "team_access_not_granted",
    "access_denied",
    "ekm_access_denied",
    "no_permission",
    "not_allowed_token_type",
    "enterprise_is_restricted",
    "org_login_required",
    "unknown_error",
  ])("clears earlier pages for %s", async (error) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([channel], "next"))
      .mockResolvedValueOnce(json({ ok: false, error }));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(result.channels).toEqual([]);
    expect(result.partial).toBe(false);
    if (error !== "missing_scope") expect(JSON.stringify(result)).not.toContain(error);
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
