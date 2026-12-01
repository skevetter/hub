import { describe, expect, it, vi } from "vitest";
import type { SlackConnectionRecord } from "../../db/types.js";
import { SlackPickerService } from "./picker-service.js";

const installation: SlackConnectionRecord = {
  id: "connection",
  organizationId: "org",
  slug: "workspace",
  teamId: "T1",
  teamName: "Stored",
  botUserId: "bot",
  botAccessToken: "fake-token",
  scopes: ["channels:read"],
  providerApplicationId: null,
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

describe("Slack picker", () => {
  it("uses allowed types, follows empty pages, strips fields and caches by installation", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ ok: true, channels: [], response_metadata: { next_cursor: "secret-cursor" } }),
      )
      .mockResolvedValue(
        json({
          ok: true,
          channels: [{ id: "C1", name: "general", extra: "secret-field" }],
          response_metadata: { next_cursor: "" },
        }),
      );
    const service = new SlackPickerService({ fetch: fetcher });
    const [result, concurrent] = await Promise.all([
      service.choices(installation),
      service.choices(installation),
    ]);
    expect(result).toEqual({
      workspace: { id: "T1", name: "Stored" },
      channels: [{ id: "C1", name: "general" }],
      availability: "available",
      publicChannels: true,
      privateChannels: false,
      partial: false,
    });
    expect(concurrent).toEqual(result);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const input = fetcher.mock.calls[0]?.[0];
    if (typeof input !== "string") throw new Error("expected URL string");
    const url = new URL(input);
    expect(url.origin).toBe("https://slack.com");
    expect(url.searchParams.get("types")).toBe("public_channel");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "error" });
    await service.choices(installation);
    await service.choices({ ...installation, botAccessToken: "replacement" });
    await service.choices({ ...installation, organizationId: "other" });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("limits repeated cursors and page count", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        json({ ok: true, channels: [], response_metadata: { next_cursor: "same" } }),
      );
    const result = await new SlackPickerService({ fetch: fetcher }).choices({
      ...installation,
      scopes: ["groups:read"],
    });
    expect(result.partial).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const input = fetcher.mock.calls[0]?.[0];
    if (typeof input !== "string") throw new Error("expected URL string");
    expect(new URL(input).searchParams.get("types")).toBe("private_channel");
  });
  it("stops at five pages and filters direct messages and ungranted channels", async () => {
    let page = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
      page++;
      return json({
        ok: true,
        channels: [
          { id: "C1", name: "general" },
          { id: "D1", name: "direct", is_im: true },
          { id: "G1", name: "private", is_private: true },
        ],
        response_metadata: { next_cursor: `page-${page}` },
      });
    });
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(result.partial).toBe(true);
    expect(result.channels.every((channel) => channel.id === "C1")).toBe(true);
  });
  it("returns no channels when a later page rejects authorization", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          ok: true,
          channels: [{ id: "C1", name: "general" }],
          response_metadata: { next_cursor: "next" },
        }),
      )
      .mockResolvedValue(json({ ok: false, error: "invalid_auth" }));
    const result = await new SlackPickerService({ fetch: fetcher }).choices(installation);
    expect(result).toMatchObject({ availability: "unauthorized", partial: false, channels: [] });
  });
  it("does not serve expired results after authorization failure", async () => {
    let now = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ok: true, channels: [{ id: "C1", name: "a" }] }))
      .mockResolvedValue(json({ ok: false, error: "token_revoked" }));
    const service = new SlackPickerService({ fetch: fetcher, now: () => now });
    expect((await service.choices(installation)).channels).toHaveLength(1);
    now = 300_001;
    expect(await service.choices(installation)).toMatchObject({
      channels: [],
      availability: "unauthorized",
      partial: false,
    });
  });
  it("honors cooldown without retries and keeps partial results on later failure", async () => {
    let now = 0;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          ok: true,
          channels: [{ id: "C1", name: "a" }],
          response_metadata: { next_cursor: "next" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }))
      .mockResolvedValue(json({ ok: true, channels: [] }));
    const service = new SlackPickerService({ fetch: fetcher, now: () => now });
    expect(await service.choices(installation)).toMatchObject({
      availability: "rate_limited",
      partial: true,
    });
    expect(await service.choices(installation)).toMatchObject({
      availability: "rate_limited",
      channels: [],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    now = 10_000;
    expect((await service.choices(installation)).availability).toBe("available");
  });
  it("handles missing scopes and only accepts matching team names", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ ok: true, team: { id: "other", name: "Wrong" } }));
    const result = await new SlackPickerService({ fetch: fetcher }).choices({
      ...installation,
      scopes: ["team:read"],
    });
    expect(result).toMatchObject({
      workspace: { name: "Stored" },
      availability: "missing_scope",
      channels: [],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
