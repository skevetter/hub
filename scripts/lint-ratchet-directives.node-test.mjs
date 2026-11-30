import assert from "node:assert/strict";
import test from "node:test";
import { directiveFindings } from "./lint-ratchet/directives.mjs";

function found(file, source) {
  return directiveFindings(file, source).map((item) => [item.rule, item.line]);
}

test("counts each kind of inline suppression comment", () => {
  const source = [
    "// oxlint-disable-next-line no-console",
    "const a = 1; // eslint-disable-line no-var",
    "/* eslint-disable max-lines */",
    "// @ts-expect-error reason",
    "//@ts-ignore",
    "// @ts-nocheck",
    "const text = 'oxlint-disable is only text here';",
    "// we never use an eslint-disable comment",
  ].join("\n");
  assert.deepEqual(found("src/a.ts", source), [
    ["hub-ratchet(oxlint-disable)", 1],
    ["hub-ratchet(eslint-disable)", 2],
    ["hub-ratchet(eslint-disable)", 3],
    ["hub-ratchet(@ts-expect-error)", 4],
    ["hub-ratchet(@ts-ignore)", 5],
    ["hub-ratchet(@ts-nocheck)", 6],
  ]);
});

test("counts a directive on its own line inside a block comment", () => {
  const source = [
    "/*",
    " eslint-disable no-console",
    "*/",
    "console.log(1);",
    "/**",
    " * @ts-ignore",
    " */",
  ].join("\n");
  assert.deepEqual(found("src/a.ts", source), [
    ["hub-ratchet(eslint-disable)", 2],
    ["hub-ratchet(@ts-ignore)", 6],
  ]);
});

test("ignores directive text in strings, templates and JSX text", () => {
  const source = [
    "const a = '// oxlint-disable no-console';",
    'const b = "/* eslint-disable */";',
    "const c = `",
    "// @ts-ignore",
    "`;",
    "const d = <p>// @ts-expect-error</p>;",
  ].join("\n");
  assert.deepEqual(found("src/view.tsx", source), []);
});

test("counts a directive after a template placeholder, before a closing bracket and at the end", () => {
  const source = [
    "const a = `${1}`; // eslint-disable-line",
    "call(1 // oxlint-disable-line",
    ");",
    "function f() {",
    "  return 1; // @ts-ignore",
    "}",
    "// @ts-nocheck",
  ].join("\n");
  assert.deepEqual(found("src/a.ts", source), [
    ["hub-ratchet(eslint-disable)", 1],
    ["hub-ratchet(oxlint-disable)", 2],
    ["hub-ratchet(@ts-ignore)", 5],
    ["hub-ratchet(@ts-nocheck)", 7],
  ]);
});

test("reads JavaScript files as JavaScript", () => {
  assert.deepEqual(found("scripts/a.mjs", "// eslint-disable-next-line\nexport {};\n"), [
    ["hub-ratchet(eslint-disable)", 1],
  ]);
  assert.deepEqual(found("scripts/a.mjs", "export const x = 1;"), []);
});

test("counts a directive inside empty JSX braces", () => {
  const source = [
    "const a = (",
    "  <div>",
    "    {/* eslint-disable-next-line */}",
    "    <p />",
    "  </div>",
    ");",
  ].join("\n");
  assert.deepEqual(found("src/view.tsx", source), [["hub-ratchet(eslint-disable)", 3]]);
});

test("counts directives before closing brackets, else, in empty bodies and after the last property", () => {
  const source = [
    "call(1,",
    "// eslint-disable-next-line",
    ");",
    "if (a) {",
    "  b();",
    "// oxlint-disable-next-line",
    "}",
    "// @ts-ignore",
    "else {",
    "  c();",
    "}",
    "function f() {",
    "  // eslint-disable-next-line",
    "}",
    "const o = {",
    "  a: 1,",
    "  // oxlint-disable-next-line",
    "};",
    "try {",
    "  d();",
    "} // @ts-ignore",
    "catch {",
    "  e();",
    "}",
  ].join("\n");
  assert.deepEqual(
    found("src/a.ts", source).map(([, line]) => line),
    [2, 6, 8, 13, 17, 21],
  );
});

test("reports the right line for a block comment with CR-only line ends", () => {
  const source = "/*\r eslint-disable no-console\r*/\rconsole.log(1);";
  assert.deepEqual(found("src/a.ts", source), [["hub-ratchet(eslint-disable)", 2]]);
});

test("counts a directive after a JSX attribute and inside braces next to text", () => {
  const source = [
    "const a = (",
    "  <div",
    '    id="x" // eslint-disable-line',
    "  >",
    "    text // not a comment",
    "    {/* oxlint-disable-next-line */}",
    "  </div>",
    ");",
  ].join("\n");
  assert.deepEqual(found("src/view.tsx", source), [
    ["hub-ratchet(eslint-disable)", 3],
    ["hub-ratchet(oxlint-disable)", 6],
  ]);
});

test("counts a directive after JSX type arguments but not in the text after the tag", () => {
  const source = [
    "const a = (",
    "  <X<number> // eslint-disable-line no-console",
    '    id="x">',
    "    hello // oxlint-disable-line",
    "  </X>",
    ");",
  ].join("\n");
  assert.deepEqual(found("src/view.tsx", source), [["hub-ratchet(eslint-disable)", 2]]);
});

test("does not count text inside a JSDoc block as a separate comment", () => {
  const source = [
    "/** @type {string} // oxlint-disable no-console */",
    "export const a = 1;",
    "/**",
    " * Notes.",
    " * eslint-disable no-console",
    " */",
    "export const b = 2;",
  ].join("\n");
  assert.deepEqual(found("scripts/a.mjs", source), [["hub-ratchet(eslint-disable)", 5]]);
});
