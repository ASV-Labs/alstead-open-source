import { describe, expect, it } from "@effect/vitest";

import { LATEST_MESSAGE_PREVIEW_MAX_CHARS, latestMessagePreview } from "./LatestMessagePreview.ts";

describe("latestMessagePreview", () => {
  it("keeps the last readable line", () => {
    expect(latestMessagePreview("Built the map.\n\nAll 40 tests pass.")).toBe("All 40 tests pass.");
  });

  it("strips Markdown from the line", () => {
    expect(latestMessagePreview("## Done\n- **Fixed** the `loot` table, see [notes](x.md)")).toBe(
      "Fixed the loot table, see notes",
    );
  });

  it("skips code blocks and rules", () => {
    expect(latestMessagePreview("Run this:\n\n```sh\npnpm test\n```\n\n---\n")).toBe("Run this:");
  });

  it("skips table separators but keeps table text", () => {
    expect(latestMessagePreview("| a | b |\n|---|---|")).toBe("| a | b |");
  });

  it("returns null when nothing is readable", () => {
    expect(latestMessagePreview("")).toBeNull();
    expect(latestMessagePreview("```\ncode\n```")).toBeNull();
    expect(latestMessagePreview("---\n***")).toBeNull();
  });

  it("caps long lines at a word boundary with an ellipsis", () => {
    const preview = latestMessagePreview("word ".repeat(80));
    expect(preview).not.toBeNull();
    expect(preview!.length).toBeLessThanOrEqual(LATEST_MESSAGE_PREVIEW_MAX_CHARS);
    expect(preview!.endsWith("word…")).toBe(true);
  });

  it("cuts a single long token rather than dropping it", () => {
    const preview = latestMessagePreview("x".repeat(500));
    expect(preview).toBe(`${"x".repeat(LATEST_MESSAGE_PREVIEW_MAX_CHARS - 1)}…`);
  });

  it("handles Windows line endings", () => {
    expect(latestMessagePreview("one\r\ntwo\r\n")).toBe("two");
  });
});
