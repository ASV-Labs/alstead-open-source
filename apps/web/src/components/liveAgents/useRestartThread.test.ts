import { describe, expect, it } from "vite-plus/test";

import { canRestartThread } from "./useRestartThread";

describe("Restart", () => {
  it("is offered for a failed run, not for a usage limit or a healthy thread", () => {
    expect(
      canRestartThread({
        runtime: { status: "failed", lastErrorClass: "provider_error" },
      } as never),
    ).toBe(true);
    expect(
      canRestartThread({ runtime: { status: "failed", lastErrorClass: "usage_limit" } } as never),
    ).toBe(false);
    expect(canRestartThread({ runtime: { status: "running" } } as never)).toBe(false);
    expect(canRestartThread({ runtime: null } as never)).toBe(false);
  });
});
