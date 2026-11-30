// Runs oxlint over the whole tree and turns its output into ratchet findings:
// { file, rule, line, column, message }.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const RATCHET_CONFIG = "oxlint.ratchet.json";

const TYPED_RULE_PREFIX = "typescript-eslint(";
const SOURCE_FILE = /\.(?:ts|tsx|mjs|cjs)$/u;
const SOURCE_ROOTS = ["src/", "e2e/", "scripts/", "bin/"];
const GENERATED_FILES = new Set(["src/routeTree.gen.ts"]);
const DIRECTIVE =
  /(?:\/\/|\/\*)\s*(oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)(?![\w])/u;

// Type-aware rules need a TypeScript program. Plain JavaScript has none, so typescript-eslint
// rules there only report untyped values (about 6,500 false positives), and they are dropped.
export const SCOPES = [
  {
    name: "node",
    args: [
      "--tsconfig",
      "tsconfig.json",
      "--ignore-pattern",
      "**/*.tsx",
      "--ignore-pattern",
      "**/*.mjs",
    ],
    targets: () => ["src"],
  },
  {
    name: "start",
    args: ["--tsconfig", "tsconfig.start.json", "--ignore-pattern", "**/*.mjs"],
    targets: () => ["src", "vite.config.ts", "drizzle.config.ts"],
  },
  {
    name: "e2e",
    args: ["--tsconfig", "tsconfig.e2e.json"],
    targets: () => ["e2e", "playwright.config.ts"],
  },
  { name: "javascript", args: [], typed: false, targets: javascriptFiles },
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

// oxlint exits 1 when it reports errors, which is the normal case here.
async function runScope(root, scope) {
  const targets = scope.targets(root).filter((target) => existsSync(path.join(root, target)));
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

export function directiveFindings(file, source) {
  const findings = [];
  source.split("\n").forEach((text, index) => {
    const kind = DIRECTIVE.exec(text)?.[1];
    if (kind === undefined) return;
    const message = `inline suppression: ${kind}`;
    findings.push({ file, rule: `hub-ratchet(${kind})`, line: index + 1, column: 1, message });
  });
  return findings;
}

function isSourceFile(file) {
  const inRoot = SOURCE_ROOTS.some((prefix) => file.startsWith(prefix)) || !file.includes("/");
  return inRoot && SOURCE_FILE.test(file) && !GENERATED_FILES.has(file);
}

export function inlineDisableFindings(root) {
  return gitFiles(root, ["*.ts", "*.tsx", "*.mjs", "*.cjs"])
    .filter((file) => isSourceFile(file) && existsSync(path.join(root, file)))
    .flatMap((file) => directiveFindings(file, readFileSync(path.join(root, file), "utf8")));
}

export async function collectDiagnostics(root, scopes = SCOPES) {
  const perScope = await Promise.all(scopes.map((scope) => runScope(root, scope)));
  return [...perScope.flat(), ...inlineDisableFindings(root)];
}
