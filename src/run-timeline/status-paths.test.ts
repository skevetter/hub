import assert from "node:assert/strict";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, it } from "vitest";
import { OBSERVED_DATABASE_METHODS } from "./observed-database.js";

interface Call {
  kind: "free" | "this" | "super";
  name: string;
}

interface Owner {
  id: string;
  display: string;
  name: string;
  file: FileModel;
  cls?: ClassModel;
  root: boolean;
  calls: Call[];
}

interface ClassModel {
  name: string;
  file: FileModel;
  base?: string;
  methods: Map<string, Owner>;
}

interface FileModel {
  path: string;
  functions: Map<string, Owner>;
  classes: Map<string, ClassModel>;
  imports: Map<string, { path: string; name: string }>;
}

interface StoreSource {
  path: string;
  text: string;
}

interface StatusWrite {
  owner: string;
  ownerId: string | undefined;
  table: string;
  roots: string[];
}

const TABLES: Record<string, true | undefined> = { workflow_step_runs: true, trigger_runs: true };

function isAssignmentTerminator(token: string | undefined): boolean {
  return (
    token === "where" || token === "from" || token === "returning" || token === ";" || token === ")"
  );
}

function assignmentDepth(token: string | undefined, depth: number): number {
  if (token === "(") depth += 1;
  if (token === ")") depth -= 1;
  return depth;
}

function hasStatusAssignment(tokens: string[], cursor: number): boolean {
  let depth = 0;
  let assignment = true;
  for (; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (depth === 0 && isAssignmentTerminator(token)) break;
    if (depth === 0 && assignment) {
      if (token === "status" && tokens[cursor + 1] === "=") return true;
      assignment = false;
    }
    depth = assignmentDepth(token, depth);
    if (depth === 0 && token === ",") assignment = true;
  }
  return false;
}

function expressionName(node: ts.Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function statusProperties(object: ts.ObjectLiteralExpression): boolean {
  return object.properties.some(
    (property) => "name" in property && expressionName(property.name) === "status",
  );
}

function drizzleUpdateTable(update: ts.Expression): string | undefined {
  if (
    !ts.isCallExpression(update) ||
    !ts.isPropertyAccessExpression(update.expression) ||
    update.expression.name.text !== "update"
  )
    return undefined;
  return expressionName(update.arguments[0])?.replace(
    /[A-Z]/g,
    (letter) => `_${letter.toLowerCase()}`,
  );
}

function drizzleStatusTable(node: ts.CallExpression): string | undefined {
  if (
    !ts.isPropertyAccessExpression(node.expression) ||
    node.expression.name.text !== "set" ||
    !node.arguments[0] ||
    !ts.isObjectLiteralExpression(node.arguments[0])
  )
    return undefined;
  const table = drizzleUpdateTable(node.expression.expression);
  if (table && TABLES[table] === true && statusProperties(node.arguments[0])) return table;
  return undefined;
}

function sqlUpdateStatusTable(tokens: string[], cursor: number): string | undefined {
  if (tokens[cursor] === "only") cursor += 1;
  let table = tokens[cursor++];
  while (tokens[cursor] === ".") {
    table = tokens[cursor + 1];
    cursor += 2;
  }
  if (table === undefined || TABLES[table] !== true) return undefined;
  if (tokens[cursor] === "as") cursor += 2;
  else if (tokens[cursor] !== "set") cursor += 1;
  if (tokens[cursor++] !== "set") return undefined;
  return hasStatusAssignment(tokens, cursor) ? table : undefined;
}

function sqlStatusTables(sql: string): string[] {
  const tokens = (
    sql.match(
      /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_][a-z_0-9$]*|[^\s]/gi,
    ) ?? []
  )
    .filter((token) => !token.startsWith("--") && !token.startsWith("/*"))
    .map((token) =>
      token.startsWith("'") ? "<literal>" : token.replace(/^"|"$/g, "").toLowerCase(),
    );
  const tables: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] !== "update") continue;
    const table = sqlUpdateStatusTable(tokens, i + 1);
    if (table !== undefined) tables.push(table);
  }
  return tables;
}

function postgresStatusTables(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
    const sql = ts.isTemplateExpression(node)
      ? node.head.text +
        node.templateSpans.map((span) => ` <expression> ${span.literal.text}`).join("")
      : node.text;
    return sqlStatusTables(sql);
  }
  if (ts.isCallExpression(node)) {
    const table = drizzleStatusTable(node);
    return table === undefined ? [] : [table];
  }
  return [];
}

const DB_DIRECTORY = fileURLToPath(new URL("../db/", import.meta.url));

async function listStoreDirectory(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function readStoreSources(): Promise<StoreSource[]> {
  const store = "pg";
  const dbDirectory = DB_DIRECTORY;
  const directory = join(dbDirectory, store);
  const entries = await listStoreDirectory(directory);
  const paths = [
    join(dbDirectory, `${store}.ts`),
    ...entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => join(entry.parentPath, entry.name)),
  ];
  return Promise.all(paths.map(async (path) => ({ path, text: await readFile(path, "utf8") })));
}

function functionVariableName(node: ts.Node): string | undefined {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  )
    return node.name.text;
  return undefined;
}

function ownerDeclaration(node: ts.Node, cls: ClassModel | undefined) {
  if (
    ts.isMethodDeclaration(node) &&
    node.name &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
  ) {
    const root = !node.modifiers?.some(
      (modifier) =>
        modifier.kind === ts.SyntaxKind.PrivateKeyword ||
        modifier.kind === ts.SyntaxKind.ProtectedKeyword,
    );
    return { name: node.name.text, root, cls, method: true };
  }
  if (ts.isFunctionDeclaration(node)) {
    return { name: node.name?.text, root: false, cls: undefined, method: false };
  }
  return { name: functionVariableName(node), root: false, cls, method: false };
}

function importBindings(file: ts.SourceFile): Map<string, { path: string; name: string }> {
  const bindings = new Map<string, { path: string; name: string }>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    const path = resolve(
      dirname(file.fileName),
      statement.moduleSpecifier.text.replace(/\.js$/u, ".ts"),
    );
    for (const element of named.elements) {
      bindings.set(element.name.text, { path, name: (element.propertyName ?? element.name).text });
    }
  }
  return bindings;
}

function baseClassName(node: ts.ClassDeclaration): string | undefined {
  const heritage = node.heritageClauses?.find(
    (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
  );
  return heritage?.types[0]?.expression.getText(node.getSourceFile());
}

function declareClass(file: FileModel, node: ts.ClassDeclaration): ClassModel {
  const base = baseClassName(node);
  const cls: ClassModel = { name: node.name?.text ?? "<anonymous>", file, methods: new Map() };
  if (base !== undefined) cls.base = base;
  file.classes.set(cls.name, cls);
  return cls;
}

function declareOwner(
  file: FileModel,
  declaration: ReturnType<typeof ownerDeclaration>,
  id: string,
): Owner | undefined {
  const { name, root, cls, method } = declaration;
  if (name === undefined) return undefined;
  const display = cls === undefined ? name : `${cls.name}.${name}`;
  const owner: Owner = { id, display, name, file, root, calls: [] };
  if (cls) owner.cls = cls;
  if (method && cls) cls.methods.set(name, owner);
  else if (cls === undefined) file.functions.set(name, owner);
  return owner;
}

// Owners are keyed by declaration, never by name: two files may each declare a helper called
// `dispatch`, and a derived class may override a base method.
function discoverOwners(files: ts.SourceFile[]) {
  const models = new Map<string, FileModel>();
  const declarations = new Map<ts.Node, Owner>();
  const classes: ClassModel[] = [];
  function discover(node: ts.Node, file: FileModel, inherited?: ClassModel): void {
    const declared = ts.isClassDeclaration(node) ? declareClass(file, node) : undefined;
    if (declared) classes.push(declared);
    const declaration = ownerDeclaration(node, declared ?? inherited);
    const owner = declareOwner(file, declaration, `${file.path}#${declarations.size}`);
    if (owner) declarations.set(node, owner);
    ts.forEachChild(node, (child) => discover(child, file, declaration.cls));
  }
  for (const source of files) {
    const file: FileModel = {
      path: source.fileName,
      functions: new Map(),
      classes: new Map(),
      imports: importBindings(source),
    };
    models.set(file.path, file);
    discover(source, file);
  }
  return { models, declarations, classes };
}

function recordOwnerCall(owner: Owner, node: ts.CallExpression): void {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) owner.calls.push({ kind: "free", name: callee.text });
  if (!ts.isPropertyAccessExpression(callee)) return;
  if (callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
    owner.calls.push({ kind: "this", name: callee.name.text });
  }
  if (callee.expression.kind === ts.SyntaxKind.SuperKeyword) {
    owner.calls.push({ kind: "super", name: callee.name.text });
  }
}

function baseOf(models: Map<string, FileModel>, cls: ClassModel): ClassModel | undefined {
  if (cls.base === undefined) return undefined;
  const local = cls.file.classes.get(cls.base);
  if (local) return local;
  const binding = cls.file.imports.get(cls.base);
  return binding ? models.get(binding.path)?.classes.get(binding.name) : undefined;
}

function lookupMethod(
  models: Map<string, FileModel>,
  cls: ClassModel | undefined,
  name: string,
): Owner | undefined {
  for (let current = cls; current; current = baseOf(models, current)) {
    const method = current.methods.get(name);
    if (method) return method;
  }
  return undefined;
}

function lookupFree(models: Map<string, FileModel>, file: FileModel, name: string) {
  const local = file.functions.get(name);
  if (local) return local;
  const binding = file.imports.get(name);
  return binding ? models.get(binding.path)?.functions.get(binding.name) : undefined;
}

function resolveCall(
  models: Map<string, FileModel>,
  leaf: ClassModel,
  owner: Owner,
  call: Call,
): Owner | undefined {
  if (call.kind === "free") return lookupFree(models, owner.file, call.name);
  if (owner.cls === undefined) return undefined;
  if (call.kind === "this") return lookupMethod(models, leaf, call.name);
  return lookupMethod(models, baseOf(models, owner.cls), call.name);
}

function reachableOwners(models: Map<string, FileModel>, leaf: ClassModel, start: Owner) {
  const visited = new Set<Owner>();
  const pending = [start];
  for (let owner = pending.pop(); owner; owner = pending.pop()) {
    if (visited.has(owner)) continue;
    visited.add(owner);
    for (const call of owner.calls) {
      const target = resolveCall(models, leaf, owner, call);
      if (target) pending.push(target);
    }
  }
  return visited;
}

// A leaf class is one no other analyzed class extends. Its public methods, own or inherited and
// not overridden by a non-public one, are the entry roots.
function entryRoots(models: Map<string, FileModel>, leaf: ClassModel): Owner[] {
  const names = new Set<string>();
  for (let cls: ClassModel | undefined = leaf; cls; cls = baseOf(models, cls)) {
    for (const name of cls.methods.keys()) names.add(name);
  }
  return [...names].flatMap((name) => {
    const owner = lookupMethod(models, leaf, name);
    return owner?.root ? [owner] : [];
  });
}

function leafClasses(models: Map<string, FileModel>, classes: ClassModel[]): ClassModel[] {
  const extended = new Set(classes.map((cls) => baseOf(models, cls)));
  return classes.filter((cls) => !extended.has(cls));
}

function creditWrites(writes: StatusWrite[], reached: Set<string>, root: string): void {
  for (const write of writes) {
    if (write.ownerId !== undefined && reached.has(write.ownerId)) write.roots.push(root);
  }
}

function creditRoots(
  models: Map<string, FileModel>,
  classes: ClassModel[],
  writes: StatusWrite[],
): void {
  for (const leaf of leafClasses(models, classes)) {
    for (const root of entryRoots(models, leaf)) {
      const reached = new Set([...reachableOwners(models, leaf, root)].map((owner) => owner.id));
      creditWrites(writes, reached, root.name);
    }
  }
}

// A base the analysis cannot follow (namespace member, mixin call, missing file) would make the
// derived class look like an independent store, so a split store must resolve every base.
function assertBasesResolve(models: Map<string, FileModel>, classes: ClassModel[]): void {
  for (const cls of classes) {
    assert.ok(
      cls.base === undefined || baseOf(models, cls) !== undefined,
      `${cls.file.path}: ${cls.name} extends ${cls.base}, which the status-path analysis cannot resolve`,
    );
  }
}

function parseStoreSources(input: string | StoreSource[]) {
  const sources =
    typeof input === "string" ? [{ path: join(DB_DIRECTORY, "pg.ts"), text: input }] : input;
  return sources.map((source) =>
    ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
  );
}

// Passing several files analyzes a store split over them: classes link through `extends` and
// imports, `this.method()` resolves against the concrete store class and `super.method()` against
// the declaring class's parent.
function analyzeStatusPaths(input: string | StoreSource[]): {
  writes: StatusWrite[];
  uncovered: string[];
} {
  const files = parseStoreSources(input);
  const { models, declarations, classes } = discoverOwners(files);
  if (typeof input !== "string") assertBasesResolve(models, classes);
  const writes: StatusWrite[] = [];
  function inspect(node: ts.Node, parentOwner?: Owner): void {
    const owner = declarations.get(node) ?? parentOwner;
    const tables = postgresStatusTables(node);
    for (const table of tables) {
      writes.push({ owner: owner?.display ?? "<unowned>", ownerId: owner?.id, table, roots: [] });
    }
    if (owner && ts.isCallExpression(node)) recordOwnerCall(owner, node);
    ts.forEachChild(node, (child) => inspect(child, owner));
  }
  for (const file of files) inspect(file);
  creditRoots(models, classes, writes);
  const uncovered = writes.flatMap((write) =>
    write.roots.length === 0
      ? [`${write.owner}: ${write.table} has no public entry root`]
      : write.roots
          .filter((root) => !OBSERVED_DATABASE_METHODS.some((method) => method === root))
          .map((root) => `${root} -> ${write.owner}: ${write.table}`),
  );
  return { writes, uncovered };
}

describe("workflow status persistence observation", () => {
  it("covers every PostgreSQL status statement and every public root reaching its helpers", async () => {
    const { writes, uncovered } = analyzeStatusPaths(await readStoreSources());
    assert.ok(
      writes.some(
        (write) =>
          write.owner === "markWorkflowStepExecutionStarted" &&
          write.roots.includes("createWorkflowStepExecution"),
      ),
    );
    for (const helper of [
      "timeoutWorkflowRunOnClient",
      "timeoutWorkflowStepOnClient",
      "finishWorkflowStepAndRun",
    ]) {
      assert.ok(
        writes.some(
          (write) =>
            write.owner === helper &&
            write.roots.includes("completeWorkflowAgentExecution") &&
            write.roots.includes("completeWorkflowStep"),
        ),
      );
    }
    assert.deepEqual(uncovered, []);
  });
});
