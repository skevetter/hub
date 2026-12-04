import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ReactModule from "react";
import type * as ReactQuery from "@tanstack/react-query";
import type * as ReactStart from "@tanstack/react-start";
import type { Result } from "../contract/respond.js";
import { renderWithEffects } from "../test-utils/hook-runtime.js";
import { stepsQueryKey } from "./editor-query.js";

const state = vi.hoisted(() => ({
  options: undefined as
    | undefined
    | {
        onSuccess: (
          result: Result<{ state: "complete" }>,
          variables: { data: { triggerId?: string } },
        ) => Promise<void>;
      },
  client: undefined as unknown,
  toast: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  ...(await import("../test-utils/hook-runtime.js")).hookRuntime,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useQueryClient: () => state.client,
  useMutation: (options: NonNullable<typeof state.options>) => {
    state.options = options;
    return options;
  },
}));
vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("./functions.js", () => ({ saveTrigger: () => {} }));
vi.mock("../components/app/toast-store.js", () => ({ toast: state.toast }));

const { useSaveTrigger } = await import("./save-trigger.js");

const editorKey = ["triggers", "acme", "editor", "t1"];
const readKey = ["triggers", "acme", "read", "t1"];
const variables = { data: { triggerId: "t1" } };

function mount() {
  const client = new QueryClient();
  state.client = client;
  client.setQueryData(editorKey, "editor");
  client.setQueryData(readKey, { canManage: true });
  client.setQueryData(stepsQueryKey("acme", "t1", true), "manager steps");
  client.setQueryData(stepsQueryKey("acme", "t1", false), "member steps");
  const onSaved = vi.fn(async () => {});
  const refuse = vi.fn();
  renderWithEffects(() => useSaveTrigger("acme", { onSaved, refuse }), undefined);
  return { client, onSaved, refuse };
}

describe("saving a trigger", () => {
  beforeEach(() => {
    state.toast.mockClear();
  });

  it("locks the editor and clears the manager's cached data when the server refuses", async () => {
    const { client, onSaved, refuse } = mount();
    await state.options?.onSuccess(
      { status: "error", error: { message: "No." }, refused: true },
      variables,
    );
    expect(refuse).toHaveBeenCalledExactlyOnceWith("No.");
    expect(client.getQueryData(editorKey)).toBeUndefined();
    expect(client.getQueryData(readKey)).toBeUndefined();
    expect(client.getQueryData(stepsQueryKey("acme", "t1", true))).toBeUndefined();
    expect(client.getQueryData(stepsQueryKey("acme", "t1", false))).toBe("member steps");
    expect(onSaved).not.toHaveBeenCalled();
    expect(state.toast).not.toHaveBeenCalled();
  });

  it("leaves the editor and its cache alone when the save only failed", async () => {
    const { client, onSaved, refuse } = mount();
    await state.options?.onSuccess(
      { status: "error", error: { message: "The name is taken." } },
      variables,
    );
    expect(refuse).not.toHaveBeenCalled();
    expect(client.getQueryData(editorKey)).toBe("editor");
    expect(client.getQueryData(readKey)).toStrictEqual({ canManage: true });
    expect(onSaved).not.toHaveBeenCalled();
    expect(state.toast).not.toHaveBeenCalled();
  });

  it("returns to the list and says so after a save that went through", async () => {
    const { onSaved, refuse } = mount();
    await state.options?.onSuccess({ status: "ok", data: { state: "complete" } }, variables);
    expect(refuse).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledOnce();
    expect(state.toast).toHaveBeenCalledOnce();
  });
});
