import { isDeepStrictEqual } from "node:util";
import { diffPaths, git, latestTag } from "./git.mjs";

const uncertainPath = /(?:^|\/)\.{1,2}(?:\/|$)/u;
const packageContent = /^(?:bin|drizzle|dist|\.output)\//u;
const excluded = [
  /^(?:\.github|docs|e2e|examples|scripts)\//u,
  /^lint-baseline\.json$/u,
  /(?:^|\/)(?:__tests__|__snapshots__|test-fixtures|test-utils)\//u,
  /^src\/(?:config\/fixtures\/current-project|triggers\/fixtures)\//u,
  /^src\/(?:run-stream\/test-utils|e2e\/harness\/index)\.ts$/u,
  /(?:^|[/-])test-fixtures?\.[^/]+$/u,
  /(?:\.(?:node-test|test|spec)\.[^/]+|\.snap|\.mdx?)$/iu,
  /^(?:LICENSE|lefthook\.yml|\.nvmrc|renovate\.json|\.oxfmtrc\.json|oxlint(?:\.(?:strict|ratchet))?\.json)$/u,
  /^(?:(?:playwright|vitest)\.config\.ts|tsconfig\.e2e\.json|components\.json|paseo\.json)$/u,
  /^(?:compose\.yml|fly(?:\.example)?\.toml|hub\.yml\.example|\.env\.example|slack(?:-webhook)?-app-manifest\.yml)$/u,
];

const devScript = /^(?:test|lint|format|typecheck|check|e2e)(?::|$)/u;

function readGitManifest(ref) {
  return JSON.parse(git("show", `${ref}:package.json`));
}

// A retained script may run dev scripts through a glob, a variable, quoting, a shell
// string or an npm alias, which a name search cannot follow, so any of these makes
// every script count. A wrapper file that calls npm is invisible here and must not
// run dev scripts for the release.
const indirectRun =
  /[*?{}$`[\\'"]|run-s|run-p|npm-run-all|xargs|\beval\b|\b(?:sh|bash)\s+-c\b|\bnpm\s+(?:t|tst|test|it|cit)\b/u;

// A dev script that a build or lifecycle script runs, directly or through another
// dev script, still counts as a shipped input.
function reachedScripts(scripts) {
  const shipped = new Set(Object.keys(scripts).filter((name) => !devScript.test(name)));
  let grew = true;
  while (grew) {
    const text = [...shipped].map((name) => scripts[name]).join("\n");
    const found = Object.keys(scripts).filter((name) => !shipped.has(name) && text.includes(name));
    for (const name of found) shipped.add(name);
    grew = found.length > 0;
  }
  return shipped;
}

function shippedScripts(scripts) {
  const shipped = reachedScripts(scripts);
  if ([...shipped].some((name) => indirectRun.test(scripts[name]))) return JSON.stringify(scripts);
  return Object.fromEntries([...shipped].map((name) => [name, scripts[name]]));
}

// Key order is part of the comparison: Node resolves the conditions in "exports" and
// "imports" in the order they are written. Only the script list is order-insensitive.
function shippedManifest({ scripts = {}, ...rest }) {
  return { rest: JSON.stringify(rest), scripts: shippedScripts(scripts) };
}

function manifestShips(tag, readManifest) {
  try {
    return !isDeepStrictEqual(
      shippedManifest(readManifest(tag)),
      shippedManifest(readManifest("HEAD")),
    );
  } catch {
    return true;
  }
}

function isShipPath(path) {
  return (
    uncertainPath.test(path) ||
    packageContent.test(path) ||
    !excluded.some((pattern) => pattern.test(path))
  );
}

function shipsPath(tag, path, readManifest) {
  if (!isShipPath(path)) return false;
  return path !== "package.json" || manifestShips(tag, readManifest);
}

export function shouldShip(tag, paths, readManifest = readGitManifest) {
  return !tag || paths.some((path) => shipsPath(tag, path, readManifest));
}

if (import.meta.main) {
  const tag = latestTag();
  process.stdout.write(`${shouldShip(tag, tag ? diffPaths(tag) : [])}\n`);
}
