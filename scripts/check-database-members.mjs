#!/usr/bin/env node
// `Database` and `PgDatabase` may not grow: a new feature has its own store, and adds at most one
// repository property. Raise the number in database-members.json in the pull request that adds it.
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const TARGETS = { Database: "src/db/types.ts", PgDatabase: "src/db/pg.ts" };
const LIMITS = "scripts/database-members.json";

// Overloads share a name and count once. An `extends` counts, so it cannot be used to add methods.
export function countMembers(source, name) {
  const file = ts.createSourceFile("members.ts", source, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.find(
    (node) =>
      (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name,
  );
  if (declaration === undefined) throw new Error(`${name} was not found`);
  const names = new Set();
  for (const member of declaration.members) {
    if (member.name !== undefined) names.add(member.name.getText(file));
  }
  const inherited = ts.isInterfaceDeclaration(declaration)
    ? (declaration.heritageClauses ?? []).flatMap((clause) => clause.types)
    : [];
  return names.size + inherited.length;
}

export function growth(counts, limits) {
  return Object.entries(counts)
    .filter(([name, count]) => !(count <= limits[name]))
    .map(
      ([name, count]) =>
        `${name} has ${count} members, the limit is ${limits[name]}: give the feature its own store (MAINTAINERS.md, "Adding a table")`,
    );
}

if (import.meta.main) {
  const read = (file) => readFileSync(path.join(process.cwd(), file), "utf8");
  const counts = Object.fromEntries(
    Object.entries(TARGETS).map(([name, file]) => [name, countMembers(read(file), name)]),
  );
  const problems = growth(counts, JSON.parse(read(LIMITS)));
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
