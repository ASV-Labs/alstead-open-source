import { describe, expect, it } from "vite-plus/test";

import { renderThirdPartyNoticesText } from "./legal-notices.ts";

const manifest = {
  schemaVersion: 1,
  entries: [
    {
      bundles: ["desktop", "web"],
      kind: "custom",
      license: "MIT",
      name: "T3 Code",
      noticeText: "MIT License\n\nCopyright (c) 2026 T3 Tools Inc.\n",
      sourceUrl: "https://github.com/pingdotgg/t3code",
      version: null,
    },
    {
      bundles: ["web"],
      kind: "package",
      license: "Apache-2.0",
      name: "example-package",
      noticeText: "Apache License text",
      sourceUrl: null,
      version: "1.2.3",
    },
  ],
};

describe("renderThirdPartyNoticesText", () => {
  it("lists every component with its licence, source and notice text", () => {
    const text = renderThirdPartyNoticesText(manifest);
    expect(text).toContain("Copyright (c) 2026 T3 Tools Inc.");
    expect(text).toContain("example-package 1.2.3");
    expect(text).toContain("Licence: Apache-2.0");
    expect(text).toContain("Source: https://github.com/pingdotgg/t3code");
    expect(text).toContain("the 2 components");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("rejects a malformed manifest instead of writing a partial notice", () => {
    expect(() => renderThirdPartyNoticesText({ schemaVersion: 1, entries: [{}] })).toThrow();
  });
});
