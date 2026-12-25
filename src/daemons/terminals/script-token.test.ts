import { describe, expect, test } from "vitest";
import { maskToken, TokenHandover } from "./script-token.js";

const TOKEN = "ghs_0123456789abcdefghij";

describe("masking", () => {
  test.each([
    ["whole", [`a ${TOKEN} b`], ["a [token] b"]],
    ["wrapped", [`a ${TOKEN.slice(0, 5)}`, `${TOKEN.slice(5)} b`], ["a [token]", " b"]],
    ["cut off at the start of a capture", [`${TOKEN.slice(-10)} b`], ["[token] b"]],
    ["still being printed", [`a ${TOKEN.slice(0, 10)}`, ""], ["a [token]", ""]],
    ["only mentioned by its prefix", ["ghs_ tokens"], ["ghs_ tokens"]],
  ])("a token %s", (_name, lines, masked) => {
    expect(maskToken(lines, TOKEN)).toEqual(masked);
  });
});

describe("the handover", () => {
  const capture = { lines: ["", "__HUB_READY_m__", "out"], totalLines: 3 };

  test("drops the wrapper's lines and answers once", () => {
    const sent: string[] = [];
    const handover = new TokenHandover(TOKEN, "m", (data) => sent.push(data));
    expect(handover.read(capture)).toEqual({
      capture: { lines: ["out"], totalLines: 1 },
      lost: false,
    });
    handover.read(capture);
    expect(sent).toEqual([`${TOKEN}\n`]);
  });

  test("tries again when nothing left Hub", () => {
    let attempts = 0;
    const handover = new TokenHandover(TOKEN, "m", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("not connected");
    });
    handover.read(capture);
    handover.read(capture);
    handover.read(capture);
    expect(attempts).toBe(2);
  });
});
