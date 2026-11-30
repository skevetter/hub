import { execFileSync } from "node:child_process";

// The Playwright app spawns dist/e2e/harness/browser-child.js, so its import closure ships.
const allowedTestArea = new Set([
  "dist/e2e/harness/browser-account-emails.js",
  "dist/e2e/harness/browser-account-setup.js",
  "dist/e2e/harness/browser-billing.js",
  "dist/e2e/harness/browser-child.js",
  "dist/e2e/harness/browser-provider-applications.js",
  "dist/e2e/harness/browser-providers.js",
  "dist/test-utils/slack-socket-fixture.js",
]);

const testArea = [
  /\.(?:test|spec)\.[^/]+$/u,
  /(?:^|\/)(?:__tests__|__snapshots__)\//u,
  /(?:^|\/)test-utils(?:\/|\.[^/]+$)/u,
  /(?:^|[/-])test-fixtures?(?:\.[^/]+$|\/)/u,
  /(?:^|\/)test-daemon\.[^/]+$/u,
  /^dist\/e2e\//u,
];

export function unexpectedTestFiles(paths) {
  return paths
    .filter((path) => path.startsWith("dist/"))
    .filter((path) => testArea.some((pattern) => pattern.test(path)))
    .filter((path) => !allowedTestArea.has(path))
    .sort();
}

function tarballPaths(tarball) {
  const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 1 << 26 });
  return listing
    .split("\n")
    .filter(Boolean)
    .map((path) => path.replace(/^package\//u, ""));
}

function packedPaths() {
  const json = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  return JSON.parse(json).flatMap((pack) => pack.files.map((file) => file.path));
}

if (import.meta.main) {
  const tarball = process.argv[2];
  const paths = tarball ? tarballPaths(tarball) : packedPaths();
  const shipped = paths.filter((path) => path.startsWith("dist/"));
  if (shipped.length === 0) throw new Error("The package has no dist/ files; build it first");
  const unexpected = unexpectedTestFiles(paths);
  if (unexpected.length > 0) {
    throw new Error(
      `The package ships ${unexpected.length} test files:\n${unexpected.slice(0, 20).join("\n")}`,
    );
  }
  process.stdout.write(`Package holds ${shipped.length} dist files and no test files\n`);
}
