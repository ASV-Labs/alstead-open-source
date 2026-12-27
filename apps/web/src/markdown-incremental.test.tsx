import { CHAT_MARKDOWN_REHYPE_PLUGINS } from "@alstead/shared/markdownPipeline";
import type { Root } from "mdast";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Plugin } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { remarkCodexDirectives } from "@alstead/shared/codexMarkdownDirectives";
import { remarkGithubAlerts } from "@alstead/shared/markdownGithubAlerts";
import { createIncrementalMarkdownPlugin } from "./markdown-incremental";
import { remarkNormalizeListItemIndentation } from "@alstead/shared/markdownListIndentation";

function render(
  source: string,
  incremental?: Plugin<[], Root>,
  parsedSources?: string[],
  options?: { readonly captureTree?: boolean },
) {
  let tree: Root | undefined;
  const observeParsing: Plugin<[], Root> = function () {
    const original = this.parser;
    if (original) {
      this.parser = (text, file) => {
        parsedSources?.push(text);
        return original(text, file);
      };
    }
  };
  const capture: Plugin<[], Root> = () => (root) => {
    tree = structuredClone(root);
  };
  const html = renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={[
        observeParsing,
        ...(options?.captureTree === false ? [] : [capture]),
        remarkGfm,
        remarkGithubAlerts,
        remarkNormalizeListItemIndentation,
        remarkCodexDirectives,
        ...(incremental ? [incremental] : []),
      ]}
      rehypePlugins={CHAT_MARKDOWN_REHYPE_PLUGINS}
    >
      {source}
    </ReactMarkdown>,
  );
  return { html, tree };
}

const prefix = "# Before\n\n```ts\nconst values = [1, 2];\n```\n\n";

describe("incremental Markdown parsing", () => {
  it("keeps the document prefix cached when list recovery parses contain fences", () => {
    const source =
      prefix +
      "-       first block\n\n        ```ts\n        const nested = 1;\n        ```\n\n        tail";
    const incremental = createIncrementalMarkdownPlugin();
    const parsedSources: string[] = [];
    expect(render(source, incremental, parsedSources)).toEqual(render(source));
    parsedSources.length = 0;
    const next = source + " more";
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).not.toContain(next);
    expect(parsedSources.some((text) => text.startsWith("t3-markdown-inline-prefix:"))).toBe(true);
  });

  it.each([
    "a\n===\n\nb\n---\n",
    "- first\n\n  continued\n\n- next\n",
    "> quoted\n>\n> ```js\n> abc\n> ```\n\nend",
    "<div>\nhello\n\n</div>\n\nend",
    "[ref]\n\n[ref]: /later",
    "a[^x]\n\n[^x]: note",
    "a | b\n--|--\na | b\n",
    "```\na\n```\n\nnext\n\n~~~\nb\n~~~\n\nmore",
    "\n\n\tcode\n\nmore",
    "text <https://example.com> *bold*",
    "> [!NOTE]\n> alert\n\n- [ ] task",
    "\uFEFFtext after a byte-order mark",
  ])("preserves the parse tree, positions, and HTML while streaming %j", (tail) => {
    const source = prefix + tail;
    const incremental = createIncrementalMarkdownPlugin();
    for (let end = 0; end <= source.length; end++) {
      const text = source.slice(0, end);
      expect(render(text, incremental), `prefix ${end}`).toEqual(render(text));
    }
  });

  it.each(["\r\n", "\r"])("preserves partial %j line endings", (newline) => {
    const source = (prefix + "next\n\n```\nlast\n```\n\nend").replaceAll("\n", newline);
    const incremental = createIncrementalMarkdownPlugin();
    for (let end = 0; end <= source.length; end++) {
      const text = source.slice(0, end);
      expect(render(text, incremental)).toEqual(render(text));
    }
  });

  it("updates earlier references when definitions arrive after the cached prefix", () => {
    const before = "[later] and footnote[^note]\n\n" + prefix;
    const incremental = createIncrementalMarkdownPlugin();
    for (const tail of ["text", "[later]: /target", "[later]: /target\n\n[^note]: a note"]) {
      expect(render(before + tail, incremental)).toEqual(render(before + tail));
    }
  });

  it("handles edits, replacements, and repeated renders without leaking transformed nodes", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const documents = [
      prefix + "- first\n - second",
      prefix + "> [!NOTE]\n> transformed alert",
      prefix + "plain text",
      "replacement without fences",
      prefix.replace("Before", "Edited") + "edited prefix",
      prefix + "plain text",
      prefix + "plain text",
    ];
    for (const document of documents) {
      expect(render(document, incremental)).toEqual(render(document));
    }
  });

  it("does not freeze unclosed, nested, indented, or mismatched fences", () => {
    const prefixes = [
      "```\nopen\n\n",
      "````\n```\n\n",
      "> ```\n> code\n> ```\n\n",
      "- ```\n  code\n  ```\n\n",
      "    ```\n    code\n    ```\n\n",
      "<script>\n```\ncode\n```\n\n",
    ];
    for (const start of prefixes) {
      const incremental = createIncrementalMarkdownPlugin();
      for (const tail of ["", "text", "\n```\n", "\n```\n\nnext"]) {
        expect(render(start + tail, incremental)).toEqual(render(start + tail));
      }
    }
  });

  it("caches completed prose paragraphs, headings, tables, and blockquotes without fenced code blocks", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const parsedSources: string[] = [];
    const prosePrefix = [
      "# Architecture Overview",
      "First completed paragraph with **emphasis** and `inline.ts`.",
      "| Component | Latency |\n| --- | --- |\n| Parser | <1ms |",
      "> [!TIP]\n> Incremental prose caching avoids full-document re-parses.",
      "---",
      "",
    ].join("\n\n");

    expect(render(prosePrefix + "Streaming", incremental, parsedSources)).toEqual(
      render(prosePrefix + "Streaming"),
    );
    parsedSources.length = 0;

    const next = prosePrefix + "Streaming more tokens in the final paragraph";
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).toEqual(["Streaming more tokens in the final paragraph"]);
  });

  it("preserves exact AST, positions, and HTML character-by-character for prose-only documents", () => {
    const proseDoc = [
      "# Heading",
      "Paragraph one with *italic* and [link](https://example.com).",
      "- item 1\n\n  continuation inside item 1\n\n- item 2",
      "Paragraph after list.",
      "a | b\n--|--\n1 | 2",
      "> quoted line\n\n\nAfter triple newline and   \n   \nspaced blank line.",
    ].join("\n\n");

    const incremental = createIncrementalMarkdownPlugin();
    for (let end = 0; end <= proseDoc.length; end++) {
      const slice = proseDoc.slice(0, end);
      expect(render(slice, incremental), `prose prefix ${end}`).toEqual(render(slice));
    }
  });

  it("invalidates prose prefix cache when link or footnote definitions arrive later", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const first = "Refer to [spec] and note[^1].\n\nSecond completed paragraph.\n\n";
    expect(render(first + "Third", incremental)).toEqual(render(first + "Third"));
    const withDefs = first + "[spec]: https://example.com/spec\n\n[^1]: Footnote body";
    expect(render(withDefs, incremental)).toEqual(render(withDefs));
    const afterDefs = withDefs + "\n\nFourth paragraph";
    expect(render(afterDefs, incremental)).toEqual(render(afterDefs));
  });

  it("caches completed CRLF (\\r\\n\\r\\n) blocks and only parses the streaming suffix", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const parsedSources: string[] = [];
    const crlfPrefix =
      "# Windows Doc\r\n\r\nFirst completed paragraph.\r\n\r\n```ts\r\nconst ok = true;\r\n```\r\n\r\n";

    expect(render(crlfPrefix + "tail", incremental, parsedSources)).toEqual(
      render(crlfPrefix + "tail"),
    );
    parsedSources.length = 0;

    const next = crlfPrefix + "tail with more streamed tokens";
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).toEqual(["tail with more streamed tokens"]);
  });

  it("avoids O(N^2) structuredClone on read-only completed paragraphs and code blocks during streaming", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const longPrefix =
      Array.from(
        { length: 25 },
        (_, i) => `## Section ${i}\n\nParagraph ${i} with **bold** and \`code_${i}\`.`,
      ).join("\n\n") + "\n\n```ts\nconst answer = 42;\n```\n\n";

    // Prime the prefix cache.
    expect(render(longPrefix + "start", incremental)).toEqual(render(longPrefix + "start"));

    const originalStructuredClone = globalThis.structuredClone;
    let astCloneCalls = 0;
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      if (
        Array.isArray(value) ||
        (typeof value === "object" && value !== null && "type" in value)
      ) {
        astCloneCalls += 1;
      }
      return originalStructuredClone(value, options);
    }) as typeof globalThis.structuredClone;

    try {
      // Render directly without test-harness capture() so we only count AST
      // structuredClone calls inside the incremental markdown pipeline itself.
      for (let step = 1; step <= 6; step += 1) {
        const doc = longPrefix + "start" + " token".repeat(step);
        renderToStaticMarkup(
          <ReactMarkdown
            remarkPlugins={[
              remarkGfm,
              remarkGithubAlerts,
              remarkNormalizeListItemIndentation,
              remarkCodexDirectives,
              incremental,
            ]}
            rehypePlugins={CHAT_MARKDOWN_REHYPE_PLUGINS}
          >
            {doc}
          </ReactMarkdown>,
        );
      }
      // Zero AST structuredClone calls for read-only prefix blocks (paragraphs, headings, code).
      expect(astCloneCalls).toBe(0);
    } finally {
      globalThis.structuredClone = originalStructuredClone;
    }
  });

  it("does not throw RangeError on deeply nested blockquotes (depth 1200)", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const deepBlockquote = `${"> ".repeat(1200)}leaf\n\n`;
    expect(() =>
      render(deepBlockquote, incremental, undefined, { captureTree: false }),
    ).not.toThrow();
    expect(() =>
      render(`${deepBlockquote}after`, incremental, undefined, { captureTree: false }),
    ).not.toThrow();
  });

  it("skips structuredClone on ordinary frozen blockquotes and loose lists", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const prefixWithBlocks =
      Array.from({ length: 40 }, (_, i) => `> quote ${i}\n\n- item ${i}a\n\n- item ${i}b\n\n`).join(
        "",
      ) + "boundary paragraph\n\n";

    expect(render(prefixWithBlocks + "start", incremental)).toEqual(
      render(prefixWithBlocks + "start"),
    );

    const originalStructuredClone = globalThis.structuredClone;
    let astCloneCalls = 0;
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      if (
        Array.isArray(value) ||
        (typeof value === "object" && value !== null && "type" in value)
      ) {
        astCloneCalls += 1;
      }
      return originalStructuredClone(value, options);
    }) as typeof globalThis.structuredClone;

    try {
      for (let step = 1; step <= 6; step += 1) {
        renderToStaticMarkup(
          <ReactMarkdown
            remarkPlugins={[
              remarkGfm,
              remarkGithubAlerts,
              remarkNormalizeListItemIndentation,
              remarkCodexDirectives,
              incremental,
            ]}
            rehypePlugins={CHAT_MARKDOWN_REHYPE_PLUGINS}
          >
            {prefixWithBlocks + "start" + " token".repeat(step)}
          </ReactMarkdown>,
        );
      }
      expect(astCloneCalls).toBe(0);
    } finally {
      globalThis.structuredClone = originalStructuredClone;
    }
  });
});
