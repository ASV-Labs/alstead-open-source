import { resolvePathLinkTarget } from "@alstead/shared/fileLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalLinkActivation,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  sanitizeTerminalHyperlinkUri,
  type TerminalBufferLineLike,
} from "./terminal-links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it("finds http urls and path tokens", () => {
    const line =
      "failed at https://example.com/docs and src/components/ThreadTerminalDrawer.tsx:42";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 10,
        end: 34,
      },
      {
        kind: "path",
        text: "src/components/ThreadTerminalDrawer.tsx:42",
        start: 39,
        end: 81,
      },
    ]);
  });

  it("classifies uppercase schemes as URLs at activation time too", () => {
    expect(isTerminalUrl("HTTPS://example.com/docs")).toBe(true);
    expect(isTerminalUrl("Http://example.com")).toBe(true);
    expect(isTerminalUrl("src/components/main.ts")).toBe(false);
    expect(isTerminalUrl("httpsdocs/readme.md")).toBe(false);
  });

  it("finds URLs regardless of scheme casing", () => {
    expect(extractTerminalLinks("open HTTPS://example.com/docs")).toEqual([
      {
        kind: "url",
        text: "HTTPS://example.com/docs",
        start: 5,
        end: 29,
      },
    ]);
  });

  it("trims trailing punctuation from links", () => {
    const line = "(https://example.com/docs), ./src/main.ts:12.";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 1,
        end: 25,
      },
      {
        kind: "path",
        text: "./src/main.ts:12",
        start: 28,
        end: 44,
      },
    ]);
  });

  it("finds Windows absolute paths with forward slashes", () => {
    const line = "see C:/Users/someone/project/src/file.ts:42 for details";
    const path = "C:/Users/someone/project/src/file.ts:42";
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: path,
        start,
        end: start + path.length,
      },
    ]);
  });

  it("trims trailing punctuation from Windows forward-slash paths", () => {
    const line = "(C:/tmp/x.ts).";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: "C:/tmp/x.ts",
        start: 1,
        end: 12,
      },
    ]);
  });

  it("keeps a trailing colon on URLs", () => {
    expect(extractTerminalLinks("GET https://example.test/items/foo:")).toEqual([
      { kind: "url", text: "https://example.test/items/foo:", start: 4, end: 35 },
    ]);
  });

  it.each([
    ["./main.go:10:5: undefined: x", "./main.go:10:5"],
    ["/home/dev/app/src/main.c:10:5: error: expected ';'", "/home/dev/app/src/main.c:10:5"],
    ["C:\\dev\\app\\src\\main.c:10:5: error: expected ';'", "C:\\dev\\app\\src\\main.c:10:5"],
    ["wrote ./out/report.txt:", "./out/report.txt"],
  ])("drops the colon that ends a compiler diagnostic location in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });

  it("preserves trailing spaces on continued segments for downstream offsets", () => {
    const firstSegment = "prefix   ";
    const secondSegment = "https://example.com/path";
    const lines = [createBufferLine(firstSegment), createBufferLine(secondSegment, true)];

    const wrappedLine = collectWrappedTerminalLinkLine(2, (index) => lines[index]);

    expect(wrappedLine?.text).toBe(`${firstSegment}${secondSegment}`);
    expect(extractTerminalLinks(wrappedLine?.text ?? "")).toEqual([
      {
        kind: "url",
        text: secondSegment,
        start: firstSegment.length,
        end: firstSegment.length + secondSegment.length,
      },
    ]);
  });
});

describe("resolvePathLinkTarget", () => {
  it("resolves relative paths against cwd", () => {
    expect(
      resolvePathLinkTarget(
        "src/components/ThreadTerminalDrawer.tsx:42:7",
        "/Users/jordan/project",
      ),
    ).toBe("/Users/jordan/project/src/components/ThreadTerminalDrawer.tsx:42:7");
  });

  it("keeps absolute paths unchanged", () => {
    expect(
      resolvePathLinkTarget("/Users/jordan/project/src/main.ts:12", "/Users/jordan/project"),
    ).toBe("/Users/jordan/project/src/main.ts:12");
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget("C:/Users/jordan/project/src/main.ts:12", "C:\\Users\\jordan\\project"),
    ).toBe("C:/Users/jordan/project/src/main.ts:12");
  });

  it("keeps the line and column of a compiler diagnostic", () => {
    const [link] = extractTerminalLinks("/Users/jordan/project/main.c:10:5: error: expected ';'");
    expect(resolvePathLinkTarget(link?.text ?? "", "/Users/jordan/project")).toBe(
      "/Users/jordan/project/main.c:10:5",
    );
  });
});

describe("isTerminalLinkActivation", () => {
  it("requires cmd on macOS", () => {
    expect(
      isTerminalLinkActivation(
        {
          metaKey: true,
          ctrlKey: false,
        },
        "MacIntel",
      ),
    ).toBe(true);
    expect(
      isTerminalLinkActivation(
        {
          metaKey: false,
          ctrlKey: true,
        },
        "MacIntel",
      ),
    ).toBe(false);
  });

  it("requires ctrl on non-macOS", () => {
    expect(
      isTerminalLinkActivation(
        {
          metaKey: false,
          ctrlKey: true,
        },
        "Win32",
      ),
    ).toBe(true);
    expect(
      isTerminalLinkActivation(
        {
          metaKey: true,
          ctrlKey: false,
        },
        "Linux",
      ),
    ).toBe(false);
  });
});

describe("sanitizeTerminalHyperlinkUri", () => {
  it("allows safe http and https URLs", () => {
    expect(sanitizeTerminalHyperlinkUri("https://example.com/docs?q=1#top")).toEqual({
      kind: "url",
      href: "https://example.com/docs?q=1#top",
    });
    expect(sanitizeTerminalHyperlinkUri("HTTP://localhost:3000/status")).toEqual({
      kind: "url",
      href: "http://localhost:3000/status",
    });
  });

  it("allows local file:/// and file://localhost/ URIs and decodes path and line position", () => {
    expect(sanitizeTerminalHyperlinkUri("file:///Users/dev/my%20file.ts")).toEqual({
      kind: "path",
      target: "/Users/dev/my file.ts",
      href: "file:///Users/dev/my%20file.ts",
    });
    expect(sanitizeTerminalHyperlinkUri("file:///Users/dev/app.ts#L42C7")).toEqual({
      kind: "path",
      target: "/Users/dev/app.ts:42:7",
      href: "file:///Users/dev/app.ts#L42C7",
    });
    expect(sanitizeTerminalHyperlinkUri("file://localhost/tmp/report.md")).toEqual({
      kind: "path",
      target: "/tmp/report.md",
      href: "file://localhost/tmp/report.md",
    });
    expect(sanitizeTerminalHyperlinkUri("file:///C:/Users/dev/app.ts")).toEqual({
      kind: "path",
      target: "C:/Users/dev/app.ts",
      href: "file:///C:/Users/dev/app.ts",
    });
  });

  it.each([
    "file://evil-host/share/payload.sh",
    "file:////evil-host/share/payload.sh",
    "file://10.0.0.1/c$/Windows/System32",
    "https://github.com@evil.test/login",
    "http://user:pass@evil.test/dashboard",
    "javascript:alert(1)",
    "JAVASCRIPT:void(0)",
    "data:text/html,<script>alert(1)</script>",
    "vscode:file/etc/passwd",
    "mailto:attacker@example.test",
    "vbscript:msgbox(1)",
    "ftp://example.com/file",
    "-rf",
    "--open-editor",
    "https://example.com/\ninjected",
    "https://example.com/\r\nfoo",
    "https://example.com/\u0000null",
    "https://example.com/\u0085c1control",
    "https://example.com/\u009bcsi",
    "https://example.com/\u202espoofed",
    "https://example.com/\u2066isolate",
    "https://example.com/\u200bzwsp",
    "https://example.com/\ufeffbom",
    "file:///tmp/bad%00null.ts",
    "file:///tmp/bad%0anewline.ts",
    "file:///tmp/bad%E2%80%AEbidi.ts",
    "file:///%E0%A4%A",
    "",
    "   ",
  ])("rejects dangerous or malformed OSC 8 URI %j", (rawUri) => {
    expect(sanitizeTerminalHyperlinkUri(rawUri)).toBeNull();
  });
});

describe("resolveTerminalLinkTarget", () => {
  it("never falls through from rejected dangerous URI schemes into editor path resolution", () => {
    for (const dangerous of [
      "javascript:alert(1)",
      "data:text/plain,hello",
      "vscode:file/etc/passwd",
      "mailto:test@example.com",
      "file://evil-host/share/run.sh",
      "file:////evil-host/share/run.sh",
      "\\\\evil-host\\share\\run.sh",
      "//evil.test/path/to/file.ts",
      "https://github.com@evil.test/login",
      "src/\u202efile.ts",
      "src/\u200bfile.ts",
      "-flag-injection",
      "src/file.ts\u0000",
    ]) {
      expect(resolveTerminalLinkTarget(dangerous, "/Users/dev/project")).toBeNull();
    }
  });

  it("resolves local file:///, http(s)://, and safe relative/Windows paths", () => {
    expect(resolveTerminalLinkTarget("https://example.com/path", "/Users/dev/project")).toEqual({
      kind: "url",
      url: "https://example.com/path",
    });
    expect(resolveTerminalLinkTarget("file:///Users/dev/app.ts#L10", "/Users/dev/project")).toEqual(
      {
        kind: "path",
        target: "/Users/dev/app.ts:10",
      },
    );
    expect(resolveTerminalLinkTarget("src/main.ts:12:4", "/Users/dev/project")).toEqual({
      kind: "path",
      target: "/Users/dev/project/src/main.ts:12:4",
    });
    expect(resolveTerminalLinkTarget("C:/Users/dev/app.ts:5", "C:\\Users\\dev")).toEqual({
      kind: "path",
      target: "C:/Users/dev/app.ts:5",
    });
  });
});
