// Finds inline suppression comments. The TypeScript parser tells comments from strings,
// templates and JSX text, which a line regex cannot.
import ts from "typescript";

const DIRECTIVE =
  /^\s*\*?\s*(oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)(?![\w])/u;
const OPENER = /^(?:\/\/+|\/\*+)/u;

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  return file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

function isJsx(node) {
  return ts.SyntaxKind[node.kind].startsWith("Jsx");
}

// Trivia before a token belongs to that token's start, so leading ranges at every node start,
// plus trailing ranges at every node end, reach every comment. Text after a JSX node is JSX
// text, not trivia, so JSX nodes only contribute leading ranges and JSX text none.
function commentRanges(sourceFile) {
  const text = sourceFile.text;
  const ranges = new Map();
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText) return;
    const found = ts.getLeadingCommentRanges(text, node.pos) ?? [];
    if (!isJsx(node)) found.push(...(ts.getTrailingCommentRanges(text, node.end) ?? []));
    if (node.kind === ts.SyntaxKind.JsxExpression) {
      const inside = node.getStart(sourceFile) + 1;
      found.push(...(ts.getLeadingCommentRanges(text, inside) ?? []));
      found.push(...(ts.getTrailingCommentRanges(text, inside) ?? []));
    }
    for (const range of found) ranges.set(range.pos, range);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...ranges.values()];
}

function rangeFindings(file, sourceFile, range) {
  const lines = sourceFile.text.slice(range.pos, range.end).split("\n");
  const first = sourceFile.getLineAndCharacterOfPosition(range.pos).line;
  const findings = [];
  lines.forEach((raw, index) => {
    const kind = DIRECTIVE.exec(index === 0 ? raw.replace(OPENER, "") : raw)?.[1];
    if (kind === undefined) return;
    const message = `inline suppression: ${kind}`;
    findings.push({
      file,
      rule: `hub-ratchet(${kind})`,
      line: first + index + 1,
      column: 1,
      message,
    });
  });
  return findings;
}

export function directiveFindings(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKind(file),
  );
  return commentRanges(sourceFile)
    .flatMap((range) => rangeFindings(file, sourceFile, range))
    .toSorted((left, right) => left.line - right.line);
}
