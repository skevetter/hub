import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isEntrypoint, printRunContext, repositoryFor } from "./test-context.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const sourceFile = /\.[cm]?[jt]sx?$/u;
const readMethods = /^(?:readFile|readdir|opendir|readlink|glob)(?:Sync)?$|^createReadStream$/u;

// These reads cross a function boundary or consume generated files.
const dynamicInputs = {
  "src/provider-applications/evidence-contract.test.ts": {
    path: ["e2e/apps.spec.ts", "e2e/apps-mobile.spec.ts"],
  },
  "src/run-stream/test-utils/compiled-runtime.ts": { original: [".output/server/"] },
  "src/run-timeline/failures.test.ts": { directory: ["src/"] },
  "src/run-timeline/status-paths.test.ts": {
    directory: ["src/db/memory/", "src/db/pg/"],
    path: ["src/db/memory.ts", "src/db/pg.ts"],
  },
  "src/run-timeline/secrets.test.ts": { directory: ["src/"], path: ["src/"] },
  "src/test-utils/current-project-configuration.ts": {
    path: ["src/config/fixtures/current-project/"],
  },
  "src/triggers/configuration/legacy-migration.matrix.test.ts": {
    root: ["src/config/fixtures/current-project/"],
    path: ["src/config/fixtures/current-project/"],
  },
  "src/triggers/github/webhook-spool.test.ts": {
    // These files are created by the tests under mkdtemp, not read from the repository.
    root: [],
    "join(path, name)": [],
    'join(path, "tmp")': [],
    checksumPath: [],
    final: [],
    'join(path, nameFor("quarantine"))': [],
    'join(path, "quarantine")': [],
    "disabled.root": [],
    "writable.root": [],
    quarantine: [],
    path: [],
  },
  "src/typography-policy.test.ts": { directory: ["src/"], path: ["src/"] },
};

function walk(ts, node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(ts, child, visit));
}

function staticPath(node, context, seen = new Set()) {
  const { ts, file } = context;
  if (!node) return undefined;
  if (node.getText() === "import.meta.url") return `/${file}`;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isIdentifier(node)) return identifierPath(node.text, context, seen);
  if (ts.isNewExpression(node) && node.expression.getText() === "URL") {
    const value = urlPath(node, context, seen);
    if (value !== undefined) return value;
  }
  return ts.isCallExpression(node) ? callPath(node, context, seen) : undefined;
}

function identifierPath(name, context, seen) {
  const { file, bindings } = context;
  if (name === "__dirname") return posix.dirname(`/${file}`);
  if (name === "__filename") return `/${file}`;
  if (seen.has(name)) return undefined;
  return staticPath(bindings.get(name), context, new Set([...seen, name]));
}

function urlPath(node, context, seen) {
  const [path, base] = node.arguments ?? [];
  const value = staticPath(path, context, seen);
  if (value !== undefined && base?.getText() === "import.meta.url") {
    return fileURLToPath(new URL(value, pathToFileURL(`/${context.file}`)));
  }
  return undefined;
}

function callPath(node, context, seen) {
  const method = node.expression.getText();
  if (method === "process.cwd") return "/";
  const parts = node.arguments.map((arg) => staticPath(arg, context, seen));
  if (method === "fileURLToPath") return parts[0];
  if (method === "dirname" && parts[0] !== undefined) return posix.dirname(parts[0]);
  if (!["join", "resolve"].includes(method) || parts[0] === undefined) return undefined;
  const unknown = parts.indexOf(undefined);
  if (unknown === -1) return posix[method]("/", ...parts);
  return `${posix[method]("/", ...parts.slice(0, unknown)).replace(/\/$/u, "")}/`;
}

function fsImports(ts, statements) {
  const readers = new Map();
  const fsNamespaces = new Set();
  for (const statement of statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !/^(?:node:)?fs(?:\/promises)?$/u.test(statement.moduleSpecifier.text)
    )
      continue;
    addFsImports(ts, statement.importClause, readers, fsNamespaces);
  }
  return { readers, fsNamespaces };
}

function addFsImports(ts, clause, readers, fsNamespaces) {
  if (!clause) return;
  if (clause.name) fsNamespaces.add(clause.name.text);
  const names = clause.namedBindings;
  if (!names) return;
  if (ts.isNamespaceImport(names)) fsNamespaces.add(names.name.text);
  if (!ts.isNamedImports(names)) return;
  for (const item of names.elements) {
    const imported = (item.propertyName ?? item.name).text;
    if (readMethods.test(imported)) readers.set(item.name.text, imported);
    if (imported === "promises") fsNamespaces.add(item.name.text);
  }
}

function normalizeInput(value, method, { file, directory }) {
  const path = value.replace(/^\//u, "");
  if (!path || path.startsWith("../"))
    throw new Error(`Unmapped runtime directory in ${file}: ${value}`);
  const folder =
    /^(?:readdir|opendir|glob)/u.test(method) ||
    statSync(join(directory, path), { throwIfNoEntry: false })?.isDirectory();
  const migrationRoot = ["drizzle/", "src/db/migrations/"].find((prefix) =>
    path.startsWith(prefix),
  );
  return migrationRoot ?? (folder && !path.endsWith("/") ? `${path}/` : path);
}

function fsMethod(name, { readers, fsNamespaces }) {
  const [namespace, ...properties] = name.split(".");
  return readers.get(name) ?? (fsNamespaces.has(namespace) ? properties.at(-1) : undefined);
}

function collectCallInputs(node, context, inputs) {
  const { ts, file } = context;
  if (!ts.isCallExpression(node)) return;
  const method = fsMethod(node.expression.getText(), context);
  if (!method || !readMethods.test(method)) return;
  const arg = node.arguments[0];
  const value = staticPath(arg, context);
  if (value !== undefined) {
    inputs.add(normalizeInput(value, method, context));
    return;
  }
  const fallback = dynamicInputs[file]?.[arg?.getText()];
  if (!fallback) throw new Error(`Unmapped runtime read in ${file}: ${node.getText()}`);
  for (const path of fallback) inputs.add(path);
}

export function readRuntimeInputs(ts, file, source, directory = root) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const { readers, fsNamespaces } = fsImports(ts, ast.statements);
  if (!readers.size && !fsNamespaces.size) return [];
  const bindings = new Map();
  walk(ts, ast, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      bindings.set(node.name.text, node.initializer);
    }
  });
  const inputs = new Set();
  const context = { ts, file, bindings, directory, readers, fsNamespaces };
  walk(ts, ast, (node) => collectCallInputs(node, context, inputs));
  return [...inputs].sort();
}

function recordParents(file, imports, known, parents) {
  for (const { fileName } of imports) {
    if (!fileName.startsWith(".")) continue;
    const path = posix.join(posix.dirname(file), fileName);
    const stem = path.replace(/\.[cm]?js$/u, "");
    const dependency = [path, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find((id) =>
      known.has(id),
    );
    if (!dependency) continue;
    if (!parents.has(dependency)) parents.set(dependency, []);
    parents.get(dependency).push(file);
  }
}

function testReaders(file, parents) {
  const readers = new Set([file]);
  for (const reader of readers) {
    if (testFile.test(reader)) continue;
    for (const parent of parents.get(reader) ?? []) readers.add(parent);
  }
  return [...readers].filter((reader) => testFile.test(reader));
}

export function generateRuntimeMap(directory = root) {
  const ts = createRequire(join(directory, "package.json"))("typescript");
  const files = readdirSync(join(directory, "src"), { recursive: true })
    .map((name) => `src/${name.split("\\").join("/")}`)
    .filter((name) => sourceFile.test(name));
  const known = new Set(files);
  const parents = new Map();
  const inputs = new Map();
  for (const file of files) {
    const source = readFileSync(join(directory, file), "utf8");
    if (testFile.test(file) || file.includes("/test-utils/")) {
      inputs.set(file, readRuntimeInputs(ts, file, source, directory));
    }
    recordParents(file, ts.preProcessFile(source, true, true).importedFiles, known, parents);
  }
  const map = new Map();
  for (const [file, paths] of inputs) {
    if (!paths.length) continue;
    const readers = testReaders(file, parents);
    for (const path of paths) {
      if (!map.has(path)) map.set(path, new Set());
      for (const reader of readers) map.get(path).add(reader);
    }
  }
  return Object.fromEntries(
    [...map.keys()].sort().map((path) => [path, [...map.get(path)].sort()]),
  );
}

// Format with the repository's oxfmt so a regenerated map passes format:check unchanged.
export function formatRuntimeMap(directory, map) {
  const result = spawnSync(
    join(directory, "node_modules/.bin/oxfmt"),
    ["--stdin-filepath=scripts/test-runtime-files.json"],
    { cwd: directory, input: JSON.stringify(map), encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`oxfmt could not format the runtime map: ${result.stderr}`);
  return result.stdout;
}

if (isEntrypoint(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { root: { type: "string" } } });
    const directory = repositoryFor(import.meta.url, values.root);
    printRunContext(directory, "generate scripts/test-runtime-files.json");
    const output = join(directory, "scripts/test-runtime-files.json");
    writeFileSync(output, formatRuntimeMap(directory, generateRuntimeMap(directory)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
