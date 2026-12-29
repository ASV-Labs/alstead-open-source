import type { Root, RootContent } from "mdast";
import type { Parser as UnifiedParser, Plugin } from "unified";

type Parser = UnifiedParser<Root>;

interface CachedPrefixEntry {
  readonly node: RootContent;
  readonly needsClone: boolean;
}

interface ParsedPrefix {
  source: string;
  offset: number;
  line: number;
  entries: readonly CachedPrefixEntry[];
}

const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/i;
const MAX_INCREMENTAL_CACHE_DEPTH = 100;

function hasDefinitions(root: Root | RootContent): boolean {
  const stack: Array<Root | RootContent> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "definition" || node.type === "footnoteDefinition") {
      return true;
    }
    if ("children" in node) {
      for (const child of node.children) {
        stack.push(child);
      }
    }
  }
  return false;
}

function exceedsMaxCacheDepth(root: RootContent, maxDepth = MAX_INCREMENTAL_CACHE_DEPTH): boolean {
  const stack: Array<{ node: RootContent; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) return true;
    if ("children" in node) {
      for (const child of node.children) {
        stack.push({ node: child as unknown as RootContent, depth: depth + 1 });
      }
    }
  }
  return false;
}

function isGithubAlertBlockquote(node: RootContent): boolean {
  if (node.type !== "blockquote" || !("children" in node)) return false;
  const paragraph = node.children[0];
  if (!paragraph || paragraph.type !== "paragraph" || !("children" in paragraph)) return false;
  const firstChild = paragraph.children[0];
  return (
    firstChild?.type === "text" &&
    typeof firstChild.value === "string" &&
    GITHUB_ALERT_MARKER.test(firstChild.value)
  );
}

function isSameLineOverIndentedListCode(parent: RootContent, child: RootContent): boolean {
  if (
    parent.type !== "listItem" ||
    child.type !== "code" ||
    typeof (child as { value?: unknown }).value !== "string"
  ) {
    return false;
  }
  const value = (child as { value: string }).value;
  if (!/^[\t ]/.test(value)) return false;
  const parentLine = parent.position?.start.line;
  const childLine = child.position?.start.line;
  return parentLine !== undefined && childLine !== undefined && childLine === parentLine;
}

/**
 * Remark transforms in the chat pipeline (`remarkGithubAlerts`,
 * `remarkNormalizeListItemIndentation`, `remarkCodexDirectives`) only mutate:
 * - blockquotes starting with a GitHub alert marker (`[!NOTE]`, etc.)
 * - list items containing a same-line over-indented code block
 * - directive nodes (`*Directive`)
 * Ordinary blockquotes, lists, paragraphs, headings, fenced code blocks,
 * tables, and thematic breaks are read-only and can be reused by reference
 * in O(1) without calling `structuredClone` on every streaming token.
 */
function mayBeMutatedByRemarkTransforms(root: RootContent): boolean {
  const stack: RootContent[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ((node.type as string).endsWith("Directive") || isGithubAlertBlockquote(node)) {
      return true;
    }
    if ("children" in node) {
      for (const child of node.children) {
        const childNode = child as unknown as RootContent;
        if (isSameLineOverIndentedListCode(node, childNode)) {
          return true;
        }
        stack.push(childNode);
      }
    }
  }
  return false;
}

function hasBareCarriageReturn(source: string): boolean {
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 13 && source.charCodeAt(i + 1) !== 10) {
      return true;
    }
  }
  return false;
}

function shiftPositions(root: Root | RootContent, offset: number, lines: number): void {
  const stack: Array<Root | RootContent> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.position) {
      for (const point of [node.position.start, node.position.end]) {
        if (point.offset !== undefined) point.offset += offset;
        point.line += lines;
      }
    }
    if ("children" in node) {
      for (const child of node.children) stack.push(child);
    }
  }
}

const SAFE_BLANK_LINE_BOUNDARY_TYPES = new Set<RootContent["type"]>([
  "paragraph",
  "heading",
  "thematicBreak",
  "blockquote",
  "table",
]);

function isCacheBoundaryNode(
  node: RootContent,
  source: string,
  start: number,
  end: number,
): boolean {
  // Ensure `end` sits on `node.position.end.line` before the blank-line
  // separator's leading newline so `end.line + 2` stays exact.
  if (end <= start || source[end - 1] === "\n" || source[end - 1] === "\r") return false;
  if (node.type === "code") {
    const value = source.slice(start, end);
    const opening = /^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n/.exec(value)?.[1];
    if (!opening) return false;
    const lastNewline = Math.max(value.lastIndexOf("\n"), value.lastIndexOf("\r"));
    const lastLine = value.slice(lastNewline + 1);
    const closing = new RegExp(`^ {0,3}${opening[0]}{${opening.length},}[ \\t]*$`);
    return closing.test(lastLine);
  }
  return SAFE_BLANK_LINE_BOUNDARY_TYPES.has(node.type);
}

/** Keep the full document pipeline while avoiding re-parsing completed top-level
 * blocks (fenced code blocks, paragraphs, headings, tables, blockquotes, and
 * thematic breaks) on every token. A completed block followed by a blank line
 * (LF or CRLF) is a parsing boundary. Definitions are document-wide, so they
 * require a full parse. Lists, indented code, and HTML blocks may extend across
 * blank lines, so they are only frozen once a subsequent boundary block completes.
 */
function createIncrementalMarkdownParser(parse: Parser): Parser {
  let cached: ParsedPrefix | undefined;

  return (source, file) => {
    // A BOM at the suffix boundary would be stripped by a new parser although it
    // is inside the full document. Bare CR (classic CR-only or trailing half of
    // an incoming CRLF) also falls back to a full parse so line endings stay exact.
    if (source.includes("\uFEFF") || hasBareCarriageReturn(source)) {
      return parse(source, file);
    }

    const prefix = cached && source.startsWith(cached.source) ? cached : undefined;
    const prefixCount = prefix ? prefix.entries.length : 0;
    let root: Root;
    if (prefix) {
      root = parse(source.slice(prefix.offset), file);
      if (hasDefinitions(root)) {
        cached = undefined;
        return parse(source, file);
      }
      shiftPositions(root, prefix.offset, prefix.line - 1);
      if (root.position) root.position.start = { line: 1, column: 1, offset: 0 };
      // Reuse read-only prefix blocks by reference (O(1)) and clone only
      // transform-mutable nodes (alert blockquotes, over-indented list items,
      // directives) so Remark transforms never corrupt cached AST entries.
      let prefixChildren: RootContent[] | undefined;
      try {
        prefixChildren = prefix.entries.map((entry) =>
          entry.needsClone ? structuredClone(entry.node) : entry.node,
        );
      } catch {
        // Deeply nested AST nodes can exceed structuredClone's recursion limit.
        // Drop the cache and fall back to a full non-cached parse.
        cached = undefined;
        return parse(source, file);
      }
      root.children.unshift(...prefixChildren);
    } else {
      root = parse(source, file);
      if (hasDefinitions(root)) {
        cached = undefined;
        return root;
      }
    }

    for (let index = root.children.length - 1; index >= prefixCount; index--) {
      const node = root.children[index];
      if (!node) continue;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      if (prefix && end < prefix.offset) break;
      if (!isCacheBoundaryNode(node, source, start, end)) continue;
      const separator = /^\r?\n[ \t]*\r?\n/.exec(source.slice(end))?.[0];
      if (!separator) continue;
      const offset = end + separator.length;
      // Only commit newly completed tail blocks (`prefixCount..index`);
      // already-cached prefix entries are reused without re-cloning.
      // Skip caching if any committed block exceeds safe nesting depth or
      // fails structuredClone (e.g., deeply nested blockquotes).
      const newlyCommittedEntries: CachedPrefixEntry[] = [];
      let canCache = true;
      for (let i = prefixCount; i <= index; i += 1) {
        const committedNode = root.children[i]!;
        if (exceedsMaxCacheDepth(committedNode)) {
          canCache = false;
          break;
        }
        const needsClone = mayBeMutatedByRemarkTransforms(committedNode);
        if (needsClone) {
          try {
            newlyCommittedEntries.push({
              node: structuredClone(committedNode),
              needsClone,
            });
          } catch {
            canCache = false;
            break;
          }
        } else {
          newlyCommittedEntries.push({ node: committedNode, needsClone });
        }
      }
      if (!canCache) {
        cached = undefined;
        break;
      }
      cached = {
        source: source.slice(0, offset),
        offset,
        line: node.position!.end.line + 2,
        entries: prefix ? [...prefix.entries, ...newlyCommittedEntries] : newlyCommittedEntries,
      };
      break;
    }
    return root;
  };
}

/** One cache per streaming renderer. Extra syntax plugins must use the normal
 * parser because their document-wide dependencies are not known here.
 */
export function createIncrementalMarkdownPlugin(): Plugin<[], Root> {
  let parser: Parser | undefined;
  return function () {
    const original = this.parser;
    if (!original) return;
    parser ??= createIncrementalMarkdownParser((source, file) => original(source, file) as Root);
    const parseDocument = parser;
    // ReactMarkdown creates a processor per render. Its first parse is the
    // document; transforms can then parse synthetic recovery text on that same
    // processor. Those parses must not read or replace the document's cache.
    let documentParsed = false;
    this.parser = (source, file) => {
      if (documentParsed) return original(source, file);
      documentParsed = true;
      return parseDocument(source, file);
    };
  };
}
