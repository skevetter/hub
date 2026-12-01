// Finds inline suppression comments. The TypeScript parser tells comments from strings,
// templates and JSX text, which a line regex cannot.
import ts from "typescript";

const { SyntaxKind } = ts;
const DIRECTIVE =
  /^\s*\*?\s*(oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)(?![\w])/u;
const OPENER = /^(?:\/\/+|\/\*+)/u;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/gu;

// Nodes and closing tokens after which the source text is JSX text, not trivia.
const JSX_ENDS = new Set([
  SyntaxKind.JsxElement,
  SyntaxKind.JsxOpeningElement,
  SyntaxKind.JsxClosingElement,
  SyntaxKind.JsxSelfClosingElement,
  SyntaxKind.JsxFragment,
  SyntaxKind.JsxOpeningFragment,
  SyntaxKind.JsxClosingFragment,
  SyntaxKind.JsxExpression,
]);
const JSX_END_TOKENS = new Set([SyntaxKind.GreaterThanToken, SyntaxKind.CloseBraceToken]);

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  return file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

function endsInJsxText(node, parent) {
  if (JSX_ENDS.has(node.kind)) return true;
  if (!JSX_END_TOKENS.has(node.kind) || parent === undefined) return false;
  return JSX_ENDS.has(parent.kind) && node.end === parent.end;
}

// Trivia before a token belongs to that token's start, but a comment on the same line as the
// previous token is only reachable as a trailing range of that token. Every token is visited,
// including punctuation and keywords that the AST children omit.
function commentRanges(sourceFile) {
  const text = sourceFile.text;
  const ranges = new Map();
  const visit = (node, parent) => {
    if (node.kind === SyntaxKind.JsxText || ts.isJSDoc(node)) return;
    const found = ts.getLeadingCommentRanges(text, node.pos) ?? [];
    if (!endsInJsxText(node, parent))
      found.push(...(ts.getTrailingCommentRanges(text, node.end) ?? []));
    for (const range of found) ranges.set(range.pos, range);
    for (const child of node.getChildren(sourceFile)) visit(child, node);
  };
  visit(sourceFile, undefined);
  return [...ranges.values()];
}

function commentLines(range, text) {
  const body = text.slice(range.pos, range.end);
  const lines = [];
  let start = 0;
  for (const match of body.matchAll(LINE_BREAK)) {
    lines.push({ text: body.slice(start, match.index), offset: start });
    start = match.index + match[0].length;
  }
  lines.push({ text: body.slice(start), offset: start });
  return lines;
}

function rangeFindings(file, sourceFile, range) {
  const findings = [];
  for (const [index, line] of commentLines(range, sourceFile.text).entries()) {
    const kind = DIRECTIVE.exec(index === 0 ? line.text.replace(OPENER, "") : line.text)?.[1];
    if (kind === undefined) continue;
    const row = sourceFile.getLineAndCharacterOfPosition(range.pos + line.offset).line + 1;
    const message = `inline suppression: ${kind}`;
    findings.push({ file, rule: `hub-ratchet(${kind})`, line: row, column: 1, message });
  }
  return findings;
}

export function directiveFindings(file, source) {
  const kind = scriptKind(file);
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  return commentRanges(sourceFile)
    .flatMap((range) => rangeFindings(file, sourceFile, range))
    .toSorted((left, right) => left.line - right.line);
}
