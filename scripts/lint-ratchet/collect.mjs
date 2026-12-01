// Runs oxlint over the whole tree and turns its output into ratchet findings:
// { file, rule, line, column, message }.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { directiveFindings } from "./directives.mjs";

export const RATCHET_CONFIG = "oxlint.ratchet.json";

const TYPED_RULE_PREFIX = "typescript(";
const SOURCE_FILE = /\.(?:ts|tsx|mjs|cjs)$/u;
const SOURCE_ROOTS = ["src/", "e2e/", "scripts/", "bin/"];
const GENERATED_FILES = new Set(["src/routeTree.gen.ts"]);

// Type-aware rules need a TypeScript program. Plain JavaScript has none, so typescript
// rules there only report untyped values (about 6,500 false positives), and they are dropped.
const SCRIPT_FILES = ["**/*.mjs", "**/*.cjs"];

function ignoring(...patterns) {
  return patterns.flatMap((pattern) => ["--ignore-pattern", pattern]);
}

const PLAIN_SCRIPT = /\.(?:mjs|cjs)$/u;
const LINTABLE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const BIN_SCRIPT = /^bin\/.*\.js$/u;

// owns() says which scope lints a file when only some files are named, as in a commit hook.
export const SCOPES = [
  {
    name: "node",
    args: ["--tsconfig", "tsconfig.json", ...ignoring("**/*.tsx", ...SCRIPT_FILES)],
    targets: () => ["src"],
    owns: (file) => file.startsWith("src/") && !file.endsWith(".tsx") && !PLAIN_SCRIPT.test(file),
  },
  {
    name: "start",
    args: ["--tsconfig", "tsconfig.start.json", ...ignoring(...SCRIPT_FILES)],
    targets: () => ["src", "vite.config.ts", "drizzle.config.ts"],
    owns: (file) =>
      (file.startsWith("src/") || file === "vite.config.ts" || file === "drizzle.config.ts") &&
      !PLAIN_SCRIPT.test(file),
  },
  {
    name: "e2e",
    args: ["--tsconfig", "tsconfig.e2e.json", ...ignoring(...SCRIPT_FILES)],
    targets: () => ["e2e", "playwright.config.ts"],
    owns: (file) =>
      (file.startsWith("e2e/") || file === "playwright.config.ts") && !PLAIN_SCRIPT.test(file),
  },
  {
    name: "javascript",
    args: [],
    typed: false,
    targets: javascriptFiles,
    owns: (file) => PLAIN_SCRIPT.test(file) || BIN_SCRIPT.test(file),
  },
];

function gitFiles(root, pathspecs) {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.status !== 0) throw new Error(`lint ratchet: git ls-files failed: ${result.stderr}`);
  return result.stdout.split("\0").filter((file) => file.length > 0);
}

function javascriptFiles(root) {
  return gitFiles(root, ["*.mjs", "*.cjs", "bin/*.js"]).filter((file) =>
    existsSync(path.join(root, file)),
  );
}

export function parseOxlintJson(text) {
  const { diagnostics } = JSON.parse(text);
  return diagnostics
    .filter((item) => typeof item.filename === "string")
    .map((item) => {
      const span = item.labels?.[0]?.span;
      return {
        file: item.filename,
        rule: item.code ?? "oxlint(unknown)",
        line: span?.line ?? 0,
        column: span?.column ?? 0,
        message: item.message,
      };
    });
}

export function dropTypedRules(diagnostics) {
  return diagnostics.filter((item) => !item.rule.startsWith(TYPED_RULE_PREFIX));
}

export function oxlintArgs(scope, targets) {
  return ["-c", RATCHET_CONFIG, ...scope.args, "-f", "json", ...targets];
}

function capture(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (status, signal) => {
      resolve({
        status,
        signal,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      });
    });
  });
}

const AMBIENT = /^\s*declare (?:global|module)\b/mu;

// tsgolint builds its program from the listed files only, so the module augmentations that
// give routes and history their types (the router Register, history state) must be listed
// too, or those types collapse to any and the named files get false errors.
function ambientFiles(root, scope) {
  return gitFiles(root, ["src/*.ts", "src/*.tsx"]).filter(
    (file) =>
      scope.owns(file) &&
      !GENERATED_FILES.has(file) &&
      existsSync(path.join(root, file)) &&
      AMBIENT.test(readFileSync(path.join(root, file), "utf8")),
  );
}

function scopeTargets(root, scope, files) {
  if (files === undefined) {
    return scope.targets(root).filter((target) => existsSync(path.join(root, target)));
  }
  const named = files.filter((file) => scope.owns(file) && existsSync(path.join(root, file)));
  return named.length === 0 ? [] : [...new Set([...named, ...ambientFiles(root, scope)])];
}

// oxlint exits 1 when it reports errors, which is the normal case here.
async function runScope(root, scope, files) {
  const targets = scopeTargets(root, scope, files);
  if (files !== undefined && targets.length === 0) return [];
  const bin = path.join(root, "node_modules", ".bin", "oxlint");
  const result = await capture(bin, oxlintArgs(scope, targets), root);
  if (result.status !== 0 && result.status !== 1) {
    const reason = result.signal ?? `exit ${result.status}`;
    throw new Error(
      `lint ratchet: oxlint failed in the ${scope.name} scope (${reason})\n${result.stderr}`,
    );
  }
  const found = parseOxlintJson(result.stdout);
  return scope.typed === false ? dropTypedRules(found) : found;
}

function isSourceFile(file) {
  const inRoot = SOURCE_ROOTS.some((prefix) => file.startsWith(prefix)) || !file.includes("/");
  return inRoot && SOURCE_FILE.test(file) && !GENERATED_FILES.has(file);
}

export function inlineDisableFindings(root, files) {
  const named = files === undefined ? undefined : new Set(files);
  return gitFiles(root, ["*.ts", "*.tsx", "*.mjs", "*.cjs"])
    .filter((file) => named === undefined || named.has(file))
    .filter((file) => isSourceFile(file) && existsSync(path.join(root, file)))
    .flatMap((file) => directiveFindings(file, readFileSync(path.join(root, file), "utf8")));
}

// files names repo paths to lint (a commit hook); without it the whole tree is linted.
export async function collectDiagnostics(root, scopes = SCOPES, files = undefined) {
  const lintable = files?.filter((file) => LINTABLE.test(file));
  const perScope = await Promise.all(scopes.map((scope) => runScope(root, scope, lintable)));
  return [...perScope.flat(), ...inlineDisableFindings(root, lintable)];
}
