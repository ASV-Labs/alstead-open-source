// @vitest-environment jsdom
import { describe, expect, it } from "vite-plus/test";

import { statusLabel, statusVariant } from "./ScheduledTasksSettings";

describe("ScheduledTasksSettings status presentation (P1-7c)", () => {
  it("maps skipped status to a neutral secondary badge labeled 'gate skipped'", () => {
    expect(statusVariant("skipped")).toBe("secondary");
    expect(statusLabel("skipped")).toBe("gate skipped");
  });

  it("preserves existing status variants and labels for other run statuses", () => {
    expect(statusVariant("succeeded")).toBe("success");
    expect(statusVariant("failed")).toBe("error");
    expect(statusVariant("running")).toBe("info");
    expect(statusVariant("never")).toBe("outline");
    expect(statusLabel("succeeded")).toBe("succeeded");
    expect(statusLabel("failed")).toBe("failed");
    expect(statusLabel("running")).toBe("running");
  });
});
