import assert from "node:assert/strict";
import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, it, onTestFinished } from "vitest";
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

function statusDeclarationTables(declaration: ts.Declaration): string[] {
  const parent = declaration.parent;
  if (!ts.isInterfaceDeclaration(parent)) return [];
  if (parent.name.text === "WorkflowStepRunRecord") return ["workflow_step_runs"];
  if (
    parent.name.text === "AcceptedTriggerRunRecord" ||
    parent.name.text === "RejectedTriggerRunRecord"
  )
    return ["trigger_runs"];
  return [];
}

function namedRecordTables(name: string | undefined): string[] | undefined {
  if (name === "WorkflowStepRunRecord") return ["workflow_step_runs"];
  if (
    name === "TriggerRunRecord" ||
    name === "AcceptedTriggerRunRecord" ||
    name === "RejectedTriggerRunRecord"
  )
    return ["trigger_runs"];
  return undefined;
}

function recordTypeTables(type: ts.Type): string[] {
  if (type.isUnion()) return type.types.flatMap(recordTypeTables);
  const name = type.aliasSymbol?.name ?? type.getSymbol()?.name;
  const tables = namedRecordTables(name);
  if (tables !== undefined) return tables;
  const status = type.getProperty("status");
  return (status?.declarations ?? []).flatMap(statusDeclarationTables);
}

function statusAssignmentTarget(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
  ) {
    const name = ts.isPropertyAccessExpression(node.left)
      ? node.left.name.text
      : expressionName(node.left.argumentExpression);
    if (name === "status") return node.left.expression;
  }
  return undefined;
}

function objectAssignStatusTarget(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Object" &&
    node.expression.name.text === "assign" &&
    node.arguments[0] &&
    node.arguments
      .slice(1)
      .some((argument) => ts.isObjectLiteralExpression(argument) && statusProperties(argument))
  )
    return node.arguments[0];
  return undefined;
}

function memoryStatusTables(node: ts.Node, checker: ts.TypeChecker): string[] {
  function recordTables(expression: ts.Expression): string[] {
    const recordType = checker.getTypeAtLocation(expression);
    return [...new Set(recordTypeTables(recordType))];
  }
  const assignment = statusAssignmentTarget(node);
  if (assignment !== undefined) return recordTables(assignment);
  if (ts.isObjectLiteralExpression(node) && statusProperties(node)) {
    return [
      ...new Set(
        node.properties.flatMap((property) =>
          ts.isSpreadAssignment(property) ? recordTables(property.expression) : [],
        ),
      ),
    ];
  }
  const target = objectAssignStatusTarget(node);
  return target === undefined ? [] : recordTables(target);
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

async function readStoreSources(
  store: "pg" | "memory",
  dbDirectory = DB_DIRECTORY,
): Promise<StoreSource[]> {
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

function memorySourceFiles(sources: StoreSource[]): {
  files: ts.SourceFile[];
  checker: ts.TypeChecker;
} {
  const texts = new Map(sources.map((source) => [source.path, source.text]));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    texts.has(fileName)
      ? ts.createSourceFile(
          fileName,
          texts.get(fileName) ?? "",
          languageVersion,
          true,
          ts.ScriptKind.TS,
        )
      : getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([...texts.keys()], options, host);
  const files = [...texts.keys()].map((path) => program.getSourceFile(path));
  return {
    files: files.map((file) => {
      assert.ok(file);
      return file;
    }),
    checker: program.getTypeChecker(),
  };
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

function parseStoreSources(input: string | StoreSource[], backend: string) {
  const defaultPath = join(DB_DIRECTORY, backend === "memory" ? "memory.ts" : "pg.ts");
  const sources = typeof input === "string" ? [{ path: defaultPath, text: input }] : input;
  const memory = backend === "memory" ? memorySourceFiles(sources) : undefined;
  const files =
    memory?.files ??
    sources.map((source) =>
      ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
    );
  return { files, memory };
}

// Passing several files analyzes a store split over them: classes link through `extends` and
// imports, `this.method()` resolves against the concrete store class and `super.method()` against
// the declaring class's parent.
function analyzeStatusPaths(
  input: string | StoreSource[],
  backend: "postgres" | "memory" = "postgres",
): { writes: StatusWrite[]; uncovered: string[] } {
  const { files, memory } = parseStoreSources(input, backend);
  const { models, declarations, classes } = discoverOwners(files);
  if (typeof input !== "string") assertBasesResolve(models, classes);
  const writes: StatusWrite[] = [];
  function inspect(node: ts.Node, parentOwner?: Owner): void {
    const owner = declarations.get(node) ?? parentOwner;
    const tables = memory ? memoryStatusTables(node, memory.checker) : postgresStatusTables(node);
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
    const { writes, uncovered } = analyzeStatusPaths(await readStoreSources("pg"));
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

  it("covers every memory status mutation and every public root reaching its helpers", async () => {
    const { writes, uncovered } = analyzeStatusPaths(await readStoreSources("memory"), "memory");
    for (const method of OBSERVED_DATABASE_METHODS) {
      assert.ok(
        writes.some((write) => write.roots.includes(method)),
        `memory status inventory did not reach ${method}`,
      );
    }
    for (const helper of ["timeoutWorkflowRun", "timeoutWorkflowStep", "finishWorkflowStep"]) {
      for (const table of ["workflow_step_runs", "trigger_runs"]) {
        assert.ok(
          writes.some(
            (write) =>
              write.owner.endsWith(`.${helper}`) &&
              write.table === table &&
              write.roots.includes("completeWorkflowAgentExecution") &&
              write.roots.includes("completeWorkflowStep"),
          ),
          `memory status inventory missed ${helper}: ${table}`,
        );
      }
    }
    assert.deepEqual(uncovered, []);
  });

  it("reaches memory status writers in nested store files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hub-status-paths-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const helpers = join(directory, "memory", "helpers", "workflows");
    await mkdir(helpers, { recursive: true });
    await writeFile(
      join(helpers, "link.ts"),
      `
      export interface WorkflowStepRunRecord { status: string }
      export function linkStep(step: WorkflowStepRunRecord) { step.status = "running"; }
    `,
    );
    await writeFile(
      join(directory, "memory.ts"),
      `
      import { linkStep, type WorkflowStepRunRecord } from "./memory/helpers/workflows/link.js";
      export class MemoryDatabase {
        linkWorkflowStepRunExecution(step: WorkflowStepRunRecord) { linkStep(step); }
      }
    `,
    );

    const { writes, uncovered } = analyzeStatusPaths(
      await readStoreSources("memory", directory),
      "memory",
    );
    assert.deepEqual(
      writes.map(({ owner, roots, table }) => ({ owner, roots, table })),
      [{ owner: "linkStep", roots: ["linkWorkflowStepRunExecution"], table: "workflow_step_runs" }],
    );
    assert.deepEqual(uncovered, []);
  });

  it("rejects an unobserved memory-only public status writer inserted into the actual source", async () => {
    const source = await readFile(new URL("../db/memory.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("memory.ts", source, ts.ScriptTarget.Latest, true);
    const database = file.statements.find(
      (statement): statement is ts.ClassDeclaration =>
        ts.isClassDeclaration(statement) && statement.name?.text === "MemoryDatabase",
    );
    assert.ok(database);
    const insertion = database.end - 1;
    const mutated = `${source.slice(0, insertion)}
      unobservedMemoryStatusWrite(stepRunId: string) {
        const step = this.workflowStepRuns.get(stepRunId);
        if (step !== undefined) step.status = "failed";
      }
    ${source.slice(insertion)}`;
    const { writes, uncovered } = analyzeStatusPaths(mutated, "memory");
    assert.ok(
      writes.some(
        (write) =>
          write.owner === "MemoryDatabase.unobservedMemoryStatusWrite" &&
          write.table === "workflow_step_runs",
      ),
    );
    assert.deepEqual(uncovered, [
      "unobservedMemoryStatusWrite -> MemoryDatabase.unobservedMemoryStatusWrite: workflow_step_runs",
    ]);
  });

  it("tracks typed memory aliases, replacements, helper callers and orphan helpers without treating other records or initial inserts as mutations", async () => {
    const source = await readFile(new URL("../db/memory.ts", import.meta.url), "utf8");
    const result = analyzeStatusPaths(
      `${source}
      class MemoryInventoryProbe {
        private readonly arbitrarySteps = new Map<string, WorkflowStepRunRecord>();
        private readonly arbitraryRuns = new Map<string, TriggerRunRecord>();
        createWorkflowStepExecution() { this.changeStep(); }
        addedCaller() { this.changeStep(); }
        private changeStep() {
          const original = this.arbitrarySteps.get("step");
          if (original === undefined) return;
          const renamed = original;
          renamed["status"] = "failed";
          Object.assign(renamed, { status: "failed" });
          this.arbitrarySteps.set(renamed.id, { ...renamed, status: "failed" });
          this.arbitrarySteps.set(renamed.id, { ...renamed, output: { status: "failed" } });
          const unrelated = { status: "running" };
          unrelated.status = "failed";
          const fresh: WorkflowStepRunRecord = { status: "pending" } as WorkflowStepRunRecord;
          this.arbitrarySteps.set("fresh", fresh);
        }
        addedRunWriter() {
          for (const branch of this.arbitraryRuns.values()) {
            branch.status = "failed";
            this.arbitraryRuns.set(branch.id, { ...branch, status: "failed" });
          }
        }
      }
      function orphanMemoryWriter(step: WorkflowStepRunRecord) {
        step.status = "failed";
      }
    `,
      "memory",
    );
    const probeWrites = result.writes.filter((write) =>
      write.owner.startsWith("MemoryInventoryProbe."),
    );
    assert.deepEqual(
      probeWrites.map((write) => [write.owner, write.table]),
      [
        ["MemoryInventoryProbe.changeStep", "workflow_step_runs"],
        ["MemoryInventoryProbe.changeStep", "workflow_step_runs"],
        ["MemoryInventoryProbe.changeStep", "workflow_step_runs"],
        ["MemoryInventoryProbe.addedRunWriter", "trigger_runs"],
        ["MemoryInventoryProbe.addedRunWriter", "trigger_runs"],
      ],
    );
    assert.deepEqual(result.uncovered, [
      "addedCaller -> MemoryInventoryProbe.changeStep: workflow_step_runs",
      "addedCaller -> MemoryInventoryProbe.changeStep: workflow_step_runs",
      "addedCaller -> MemoryInventoryProbe.changeStep: workflow_step_runs",
      "addedRunWriter -> MemoryInventoryProbe.addedRunWriter: trigger_runs",
      "addedRunWriter -> MemoryInventoryProbe.addedRunWriter: trigger_runs",
      "orphanMemoryWriter: workflow_step_runs has no public entry root",
    ]);
  });

  it("detects new unobserved writers, indirect helper callers and orphan helpers", () => {
    const source = `
      class Database {
        createWorkflowStepExecution() { helper(); }
        addedWriter() { helper(); }
        addedDirect() { query(\`with changed as (update public."trigger_runs" as r set "status" = 'failed' returning *) select * from changed\`); }
      }
      function helper() { query('update workflow_step_runs s set status = $1 where s.id = $2'); }
      function orphan() { query('update trigger_runs set status = $1'); }
    `;
    const result = analyzeStatusPaths(source);
    assert.ok(result.uncovered.some((path) => path.startsWith("addedWriter -> helper:")));
    assert.ok(
      result.uncovered.some((path) => path.startsWith("addedDirect -> Database.addedDirect:")),
    );
    assert.ok(result.uncovered.some((path) => path.startsWith("orphan:")));
    assert.equal(
      result.uncovered.some((path) => path.startsWith("createWorkflowStepExecution ->")),
      false,
    );
  });

  it("recognizes aliases, CTEs and quoted tables without mistaking other updates for status writes", () => {
    const result = analyzeStatusPaths(`class Database {
      updateWorkflowScriptStep() {
        query(\`with first as (update workflow_step_runs s set output = 'status = failed' where s.status = 'running' returning *)
          update public."trigger_runs" as r set values = $1, "status" = 'failed' where r.id = $2\`);
        query('update workflow_step_runs set output = case when status = $1 then $2 else $3 end where status = $4');
        query('insert into workflow_step_runs (status) values ($1) on conflict do update set output = $2');
      }
    }`);
    assert.deepEqual(
      result.writes.map((write) => write.table),
      ["trigger_runs"],
    );
    assert.deepEqual(result.uncovered, []);
  });

  it("detects future Drizzle status setters and ignores non-status setters", () => {
    const result = analyzeStatusPaths(`class Database {
      addedWriter() { db.update(schema.workflowStepRuns).set({ status: 'failed' }); }
      setOutput() { db.update(schema.workflowStepRuns).set({ output: { status: 'failed' } }); }
    }`);
    assert.equal(result.writes.length, 1);
    assert.deepEqual(result.uncovered, ["addedWriter -> Database.addedWriter: workflow_step_runs"]);
  });

  it("keeps same-named helpers in different store files apart", () => {
    const result = analyzeStatusPaths([
      {
        path: "/store/base.ts",
        text: `
          export function dispatch() { query('update trigger_runs set status = $1'); }
          export abstract class Base { unobservedWriter() { dispatch(); } }
        `,
      },
      {
        path: "/store/store.ts",
        text: `
          import { Base } from "./base.js";
          function dispatch() {}
          export class Store extends Base { createWorkflowStepExecution() { dispatch(); } }
        `,
      },
    ]);
    assert.deepEqual(result.uncovered, ["unobservedWriter -> dispatch: trigger_runs"]);
  });

  it("rejects a split store whose base class cannot be resolved", () => {
    const sources = [
      {
        path: "/store/base.ts",
        text: `export abstract class Base { write() { query('update trigger_runs set status = $1'); } }`,
      },
      {
        path: "/store/store.ts",
        text: `
          import * as Bases from "./base.js";
          export class Store extends Bases.Base { createWorkflowStepExecution() { this.write(); } }
        `,
      },
    ];
    assert.throws(() => analyzeStatusPaths(sources), /Store extends Bases\.Base/);
  });

  it("resolves this against the concrete store class and super against the parent", () => {
    const result = analyzeStatusPaths([
      {
        path: "/store/base.ts",
        text: `
          export abstract class Base {
            protected writer() { query('update trigger_runs set status = $1'); }
            viaThis() { this.writer(); }
          }
        `,
      },
      {
        path: "/store/store.ts",
        text: `
          import { Base } from "./base.js";
          export class Store extends Base {
            protected writer() {}
            createWorkflowStepExecution() { this.writer(); }
            viaSuper() { super.writer(); }
          }
        `,
      },
    ]);
    const [write] = result.writes;
    assert.equal(result.writes.length, 1);
    assert.equal(write?.owner, "Base.writer");
    assert.deepEqual(write?.roots, ["viaSuper"]);
    assert.deepEqual(result.uncovered, ["viaSuper -> Base.writer: trigger_runs"]);
  });
});
