// @effect-diagnostics nodeBuiltinImport:off - reads the stylesheet and the packaged font files on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import {
  appearanceFontStack,
  cssFontFamilies,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_SANS_FONT_STACK,
} from "./appearanceFonts";

describe("bundled IBM Plex", () => {
  // Read from disk: the test runner stubs stylesheet imports.
  const indexCss = NodeFS.readFileSync(new URL("./index.css", import.meta.url), "utf8");
  const faces = [...indexCss.matchAll(/@font-face\s*\{([^}]*)\}/gu)].map(([, body]) => ({
    family: /font-family:\s*"([^"]+)"/u.exec(body!)?.[1],
    sources: [...body!.matchAll(/url\(\s*"?([^")]+)"?\s*\)/gu)].map(([, source]) => source!),
  }));

  it("loads every face from a packaged latin woff2, never from the network", () => {
    expect(faces.length).toBeGreaterThan(0);
    const require = NodeModule.createRequire(import.meta.url);
    for (const { sources } of faces) {
      expect(sources).toHaveLength(1);
      const [source] = sources;
      expect(source).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu);
      expect(source).toMatch(
        /^@fontsource\/ibm-plex-(?:sans|mono)\/files\/[a-z-]+-latin-\d+-normal\.woff2$/u,
      );
      expect(NodeFS.existsSync(require.resolve(source!))).toBe(true);
    }
  });

  it("leads both default stacks with a bundled family", () => {
    const bundled = new Set(faces.map(({ family }) => family));
    expect([...bundled].toSorted()).toEqual(["IBM Plex Mono", "IBM Plex Sans"]);
    expect(cssFontFamilies(DEFAULT_SANS_FONT_STACK)?.startsWith('"IBM Plex Sans",')).toBe(true);
    expect(cssFontFamilies(DEFAULT_CODE_FONT_STACK)?.startsWith('"IBM Plex Mono",')).toBe(true);
    // A font picked in Settings still comes first.
    expect(appearanceFontStack("Inter", DEFAULT_SANS_FONT_STACK)).toBe(
      `Inter, ${DEFAULT_SANS_FONT_STACK}`,
    );
  });
});
