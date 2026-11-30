import { isDeepStrictEqual } from "node:util";
import { diffPaths, git, latestTag } from "./git.mjs";

const uncertainPath = /(?:^|\/)\.{1,2}(?:\/|$)/u;
const packageContent = /^(?:bin|drizzle|dist|\.output)\//u;
const excluded = [
  /^(?:\.github|docs|e2e|examples|scripts)\//u,
  /(?:^|\/)(?:__tests__|__snapshots__|test-fixtures|test-utils)\//u,
  /^src\/(?:config\/fixtures\/current-project|triggers\/fixtures)\//u,
  /(?:^|[/-])test-fixtures?\.[^/]+$/u,
  /(?:\.(?:node-test|test|spec)\.[^/]+|\.snap|\.mdx?)$/iu,
  /^(?:LICENSE|lefthook\.yml|\.nvmrc|renovate\.json|\.oxfmtrc\.json|oxlint(?:\.strict)?\.json)$/u,
  /^(?:(?:playwright|vitest)\.config\.ts|tsconfig\.e2e\.json|components\.json|paseo\.json)$/u,
  /^(?:compose\.yml|fly(?:\.example)?\.toml|hub\.yml\.example|\.env\.example|slack(?:-webhook)?-app-manifest\.yml)$/u,
];

const devScript = /^(?:test|lint|format|typecheck|check|e2e)(?::|$)/u;

function readGitManifest(ref) {
  return JSON.parse(git("show", `${ref}:package.json`));
}

// A dev script that a build or lifecycle script runs, directly or through another
// dev script, still counts as a shipped input.
function shippedScripts(scripts) {
  const shipped = new Set(Object.keys(scripts).filter((name) => !devScript.test(name)));
  let grew = true;
  while (grew) {
    const text = [...shipped].map((name) => scripts[name]).join("\n");
    const found = Object.keys(scripts).filter((name) => !shipped.has(name) && text.includes(name));
    found.forEach((name) => shipped.add(name));
    grew = found.length > 0;
  }
  return Object.fromEntries([...shipped].map((name) => [name, scripts[name]]));
}

function shippedManifest({ scripts = {}, ...rest }) {
  return { ...rest, scripts: shippedScripts(scripts) };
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
