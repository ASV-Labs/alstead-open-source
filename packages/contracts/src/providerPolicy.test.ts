import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_RUNTIME_MODE, RuntimeMode } from "./providerPolicy.ts";

describe("providerPolicy", () => {
  it("defaults runtime mode to approval-required", () => {
    expect(DEFAULT_RUNTIME_MODE).toBe("approval-required");
  });

  it("still allows explicit full-access overrides", () => {
    const decode = Schema.decodeUnknownSync(RuntimeMode);
    expect(decode("full-access")).toBe("full-access");
    expect(decode("approval-required")).toBe("approval-required");
    expect(decode("auto")).toBe("auto");
    expect(decode("auto-accept-edits")).toBe("auto-accept-edits");
  });
});
