import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { Result } from "../contract/respond.js";
import { recordRefusals, snapshotOf } from "./index.js";

const ok = (data: string): Result<string> => ({ status: "ok", data });
const refused: Result<string> = {
  status: "error",
  error: { message: "Forbidden" },
  refused: true,
};
const serviceFailure: Result<string> = { status: "error", error: { message: "Database down" } };

/** Plays one answer per fetch against a real client, as a screen would see them. */
function player(answers: (Result<string> | Error)[], lock: boolean) {
  const queue = [...answers];
  let refusal: string | null = null;
  const observer = new QueryObserver(new QueryClient(), {
    queryKey: ["snapshot"],
    retry: false,
    queryFn: recordRefusals(
      async () => {
        const next = queue.shift();
        if (next === undefined) throw new Error("no answer left");
        if (next instanceof Error) throw next;
        return next;
      },
      (message) => {
        refusal = message;
      },
    ),
  });
  return async () => {
    await observer.refetch();
    const { status, data, error, refreshFailure } = snapshotOf(
      observer.getCurrentResult(),
      lock ? refusal : undefined,
    );
    return { status, data, error, refreshFailure };
  };
}

describe("a snapshot read that can be refused", () => {
  it("keeps the last answer through a service failure that is not a refusal", async () => {
    const next = player([ok("secret"), serviceFailure], true);
    await next();
    expect(await next()).toMatchObject({
      status: "success",
      data: "secret",
      refreshFailure: { message: "Database down" },
    });
  });

  it("does not let a read the query cancelled unlock a refusal learned elsewhere", async () => {
    let refusal: string | null = null;
    const slow: { release: (result: Result<string>) => void }[] = [];
    const answers = [
      async () => ok("secret"),
      () => new Promise<Result<string>>((release) => slow.push({ release })),
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ];
    const observer = new QueryObserver(new QueryClient(), {
      queryKey: ["editor"],
      retry: false,
      queryFn: recordRefusals(
        () => (answers.shift() ?? (async () => ok("none")))(),
        (message) => {
          refusal = message;
        },
      ),
    });
    await observer.refetch();
    const unfinished = observer.refetch();
    refusal = "Forbidden";
    const replacement = observer.refetch();
    slow[0]?.release(ok("secret again"));
    await Promise.allSettled([unfinished, replacement]);
    expect(refusal).toBe("Forbidden");
    expect(snapshotOf(observer.getCurrentResult(), refusal)).toMatchObject({
      status: "error",
      data: undefined,
    });
  });

  it("does not let a request from an earlier visit answer a later one", async () => {
    const client = new QueryClient();
    const signals: AbortSignal[] = [];
    const queryFn = recordRefusals(
      ({ signal }) => {
        signals.push(signal);
        return new Promise<Result<string>>(() => {});
      },
      () => {},
    );
    const visit = () =>
      new QueryObserver(client, { queryKey: ["editor"], gcTime: 0, retry: false, queryFn });
    const first = visit();
    const leave = first.subscribe(() => {});
    leave();
    const second = visit();
    const stay = second.subscribe(() => {});
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    stay();
  });

  it("keeps showing the last answer through a refusal when nothing locks it", async () => {
    const next = player([ok("secret"), refused], false);
    expect(await next()).toMatchObject({ status: "success", data: "secret" });
    expect(await next()).toMatchObject({
      status: "success",
      data: "secret",
      refreshFailure: { message: "Forbidden" },
    });
  });

  it("withholds the last answer after a refusal until a fresh answer arrives", async () => {
    const next = player(
      [ok("secret"), refused, new TypeError("Failed to fetch"), ok("fresh")],
      true,
    );
    expect(await next()).toMatchObject({ status: "success", data: "secret" });
    expect(await next()).toMatchObject({ status: "error", data: undefined, error: "Forbidden" });
    expect(await next()).toMatchObject({ status: "error", data: undefined });
    expect(await next()).toMatchObject({ status: "success", data: "fresh", refreshFailure: null });
  });

  it("stays locked through a service failure answer that follows a refusal", async () => {
    const next = player([ok("secret"), refused, serviceFailure, ok("fresh")], true);
    await next();
    await next();
    expect(await next()).toMatchObject({ status: "error", data: undefined, error: "Forbidden" });
    expect(await next()).toMatchObject({ status: "success", data: "fresh" });
  });

  it("keeps the last answer through a network failure when no refusal came before it", async () => {
    const next = player([ok("secret"), new TypeError("Failed to fetch")], true);
    await next();
    expect(await next()).toMatchObject({ status: "success", data: "secret" });
  });
});
