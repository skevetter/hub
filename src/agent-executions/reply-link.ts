import { markdownLanguage } from "@codemirror/lang-markdown";

export function withExecutionLink(
  content: string,
  url: string | undefined,
  syntax: "markdown" | "slack" = "markdown",
): string {
  if (url === undefined) return content;
  const hasLink = syntax === "slack" ? hasSlackLink : hasMarkdownLink;
  if (content.includes(url) && hasLink(content, url)) return content;
  const footer = syntax === "slack" ? `<${url}|Open in Paseo>` : `[Open in Paseo](${url})`;
  return `${content.trimEnd()}\n\n${footer}`;
}

function hasSlackLink(content: string, url: string): boolean {
  const text = content.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu, "");
  return (
    text
      .match(/https?:\/\/[^\s<>"|`\])]+/gu)
      ?.some((candidate) => candidate.replace(/[.,;!:?]+$/u, "") === url) ?? false
  );
}

function hasMarkdownLink(content: string, url: string): boolean {
  const links = collectMarkdownLinks(content);
  return (
    links.targets.some((target) => matchesUrl(target, url)) ||
    links.references.some((key) => matchesUrl(links.definitions.get(key), url))
  );
}

interface MarkdownLinks {
  targets: string[];
  definitions: Map<string, string>;
  references: string[];
}

type MarkdownNode = ReturnType<typeof markdownLanguage.parser.parse>["topNode"];

/** Links a reader can follow. Code and images are not among them. */
function collectMarkdownLinks(content: string): MarkdownLinks {
  const links: MarkdownLinks = { targets: [], definitions: new Map(), references: [] };
  const source = ({ from, to }: { from: number; to: number }) => content.slice(from, to);
  markdownLanguage.parser.parse(content).iterate({
    enter(ref) {
      if (ref.name === "Image") return false;
      if (ref.name === "URL") links.targets.push(source(ref));
      if (ref.name === "LinkReference") return addDefinition(links, ref.node, source);
      if (ref.name === "Link") return addLink(links, ref.node, source);
      return undefined;
    },
  });
  return links;
}

type Source = (range: { from: number; to: number }) => string;

function addDefinition(links: MarkdownLinks, node: MarkdownNode, source: Source): false {
  const label = node.getChild("LinkLabel");
  const target = node.getChild("URL");
  if (label !== null && target !== null) {
    const key = referenceKey(source(label));
    if (!links.definitions.has(key)) links.definitions.set(key, source(target));
  }
  return false;
}

function addLink(links: MarkdownLinks, node: MarkdownNode, source: Source): false {
  const [open, close, destination] = node.getChildren("LinkMark");
  if (destination !== undefined) {
    const target = node.getChildren("URL").find(({ from }) => from >= destination.to);
    if (target !== undefined) links.targets.push(source(target));
  } else if (open !== undefined && close !== undefined) {
    const label = node.getChild("LinkLabel");
    const key = label === null ? "" : referenceKey(source(label));
    links.references.push(
      key === "" ? referenceKey(source({ from: open.from, to: close.to })) : key,
    );
  }
  return false;
}

function referenceKey(label: string): string {
  return label.slice(1, -1).trim().replace(/\s+/gu, " ").toLowerCase();
}

function matchesUrl(candidate: string | undefined, url: string): boolean {
  return candidate === url || candidate === `<${url}>`;
}
