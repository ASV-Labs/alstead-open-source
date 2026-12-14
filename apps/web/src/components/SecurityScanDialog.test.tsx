// @vitest-environment jsdom
import { describe, expect, it } from "vite-plus/test";

import { resolvePreCommitGateBanner } from "./SecurityScanDialog";

describe("SecurityScanDialog resolvePreCommitGateBanner", () => {
  it("reports remaining medium/low warnings accurately under Warn All policy instead of claiming all cleared", () => {
    const single = resolvePreCommitGateBanner({
      actionLabel: "Commit",
      policy: "warn",
      counts: { critical: 0, high: 0, medium: 1, low: 0, total: 1 },
    });
    expect(single.tone).toBe("warning");
    expect(single.isBlocking).toBe(false);
    expect(single.message).toContain("1 medium/low security warning remaining");
    expect(single.message).toContain("Warn All policy");
    expect(single.message).not.toContain("cleared");

    const multi = resolvePreCommitGateBanner({
      actionLabel: "Commit & Push",
      policy: "warn",
      counts: { critical: 0, high: 0, medium: 2, low: 1, total: 3 },
    });
    expect(multi.tone).toBe("warning");
    expect(multi.message).toContain("3 medium/low security warnings remaining");
  });

  it("reports all findings cleared under Warn All policy only when total findings are zero", () => {
    const cleared = resolvePreCommitGateBanner({
      actionLabel: "Push",
      policy: "warn",
      counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
    });
    expect(cleared.tone).toBe("success");
    expect(cleared.isBlocking).toBe(false);
    expect(cleared.message).toBe(
      "All security findings are cleared! You can safely continue with Push.",
    );
  });

  it("reports critical/high cleared under block-high policy and notes remaining medium/low warnings", () => {
    const withMedium = resolvePreCommitGateBanner({
      actionLabel: "Commit",
      policy: "block-high",
      counts: { critical: 0, high: 0, medium: 2, low: 0, total: 2 },
    });
    expect(withMedium.tone).toBe("success");
    expect(withMedium.isBlocking).toBe(false);
    expect(withMedium.message).toContain("All critical/high findings are cleared");
    expect(withMedium.message).toContain("2 medium/low warnings noted below");

    const clean = resolvePreCommitGateBanner({
      actionLabel: "Commit",
      policy: "block-high",
      counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
    });
    expect(clean.tone).toBe("success");
    expect(clean.message).toBe(
      "All critical/high findings are cleared! You can safely continue with Commit.",
    );
  });

  it("reports blocking destructive banner when critical/high findings remain under either policy", () => {
    const blockHigh = resolvePreCommitGateBanner({
      actionLabel: "Commit",
      policy: "block-high",
      counts: { critical: 1, high: 1, medium: 0, low: 0, total: 2 },
    });
    expect(blockHigh.tone).toBe("destructive");
    expect(blockHigh.isBlocking).toBe(true);
    expect(blockHigh.message).toContain("2 critical/high security findings");

    const warnWithBoth = resolvePreCommitGateBanner({
      actionLabel: "Push",
      policy: "warn",
      counts: { critical: 1, high: 0, medium: 2, low: 0, total: 3 },
    });
    expect(warnWithBoth.tone).toBe("destructive");
    expect(warnWithBoth.isBlocking).toBe(true);
    expect(warnWithBoth.message).toContain("1 critical/high security finding");
    expect(warnWithBoth.message).toContain("2 medium/low warnings");
  });
});
