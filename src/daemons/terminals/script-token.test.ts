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
    [
      "twice, wrapped over three lines",
      [`${TOKEN} ${TOKEN.slice(0, 3)}`, TOKEN.slice(3, 9), `${TOKEN.slice(9)}!`],
      ["[token] [token]", "", "!"],
    ],
    [
      "cut off at both edges",
      [TOKEN.slice(-9), "between", TOKEN.slice(0, 9)],
      ["[token]", "between", "[token]"],
    ],
  ])("a token %s", (_name, lines, masked) => {
    expect(maskToken(lines, TOKEN)).toEqual(masked);
  });

  // A stateless GitHub token is about 520 characters. Matching it with patterns took seconds for
  // each screen read and stopped the whole Hub.
  test("a long token does not hold up the process", () => {
    const token = `ghs_${Array.from({ length: 300 }, (_, index) => index.toString(36)).join("")}`;
    const lines = Array.from({ length: 400 }, () => "npm http fetch GET 200 ".repeat(10));
    const started = performance.now();
    for (let read = 0; read < 20; read += 1) maskToken(lines, `${token}${String(read)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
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
