import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ReactModule from "react";
import type * as ReactQuery from "@tanstack/react-query";
import type { Result } from "../contract/respond.js";
import { renderWithEffects } from "../test-utils/hook-runtime.js";

const query = vi.hoisted(() => ({
  options: undefined as
    | undefined
    | {
        queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
      },
  result: {} as Record<string, unknown>,
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  ...(await import("../test-utils/hook-runtime.js")).hookRuntime,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useQuery: (options: NonNullable<typeof query.options>) => {
    query.options = options;
    return query.result;
  },
}));

const { useSnapshotQuery } = await import("./index.js");

const refused: Result<string> = {
  status: "error",
  error: { message: "Forbidden" },
  refused: true,
};
const ok: Result<string> = { status: "ok", data: "fresh" };
const signal = () => new AbortController().signal;

function mount(withholdAfterRefusal: boolean) {
  return renderWithEffects(
    () =>
      useSnapshotQuery({
        queryKey: ["snapshot"],
        queryFn: async () => ok,
        withholdAfterRefusal,
      }),
    undefined,
  );
}

describe("a snapshot hook that withholds content after a refusal", () => {
  beforeEach(() => {
    query.result = {
      data: "secret",
      error: null,
      isPending: false,
      isRefetchError: false,
      isFetching: false,
      refetch: async () => undefined,
    };
  });

  it("reports content until a refusal arrives, then withholds it and says why", async () => {
    let next: Result<string> = refused;
    const hook = renderWithEffects(
      () =>
        useSnapshotQuery({
          queryKey: ["snapshot"],
          queryFn: async () => next,
          withholdAfterRefusal: true,
        }),
      undefined,
    );
    expect(hook.current).toMatchObject({ status: "success", data: "secret", refused: false });
    await query.options?.queryFn({ signal: signal() }).catch(() => undefined);
    expect(hook.current).toMatchObject({ status: "error", data: undefined, refused: true });
    next = ok;
    await query.options?.queryFn({ signal: signal() });
    expect(hook.current).toMatchObject({ status: "success", data: "secret", refused: false });
  });

  it("stays locked through a service failure answer", async () => {
    let next: Result<string> = refused;
    const hook = renderWithEffects(
      () =>
        useSnapshotQuery({
          queryKey: ["snapshot"],
          queryFn: async () => next,
          withholdAfterRefusal: true,
        }),
      undefined,
    );
    await query.options?.queryFn({ signal: signal() }).catch(() => undefined);
    next = { status: "error", error: { message: "Database down" } };
    await query.options?.queryFn({ signal: signal() }).catch(() => undefined);
    expect(hook.current).toMatchObject({ status: "error", data: undefined, refused: true });
  });

  it("withholds content for a refusal learned elsewhere", () => {
    const hook = mount(true);
    hook.current.refuse("Forbidden");
    expect(hook.current).toMatchObject({ status: "error", refused: true, error: "Forbidden" });
  });

  it("does nothing about refusals when the lock is not requested", async () => {
    const hook = renderWithEffects(
      () =>
        useSnapshotQuery({
          queryKey: ["snapshot"],
          queryFn: async () => refused,
        }),
      undefined,
    );
    await query.options?.queryFn({ signal: signal() }).catch(() => undefined);
    expect(hook.current).toMatchObject({ status: "success", data: "secret", refused: false });
  });
});
