import { describe, expect, it } from "vite-plus/test";

import {
  OFFLINE_GUIDES,
  OFFLINE_GUIDE_CATEGORIES,
  OFFLINE_GUIDE_CATEGORY_LABELS,
  searchOfflineGuides,
  type OfflineGuideCategory,
} from "./offlineGuides.ts";

describe("offlineGuides catalog", () => {
  it("contains 14 unique, well-formed offline guides covering core Workshop workflows", () => {
    expect(OFFLINE_GUIDES).toHaveLength(14);

    const ids = new Set(OFFLINE_GUIDES.map((guide) => guide.id));
    expect(ids.size).toBe(OFFLINE_GUIDES.length);

    const validCategories = new Set<OfflineGuideCategory>(
      OFFLINE_GUIDE_CATEGORIES.map((category) => category.id),
    );

    for (const guide of OFFLINE_GUIDES) {
      expect(guide.title.trim().length).toBeGreaterThan(0);
      expect(guide.summary.trim().length).toBeGreaterThan(0);
      expect(guide.keywords.length).toBeGreaterThan(0);
      expect(guide.steps.length).toBeGreaterThanOrEqual(3);
      expect(validCategories.has(guide.category)).toBe(true);
      expect(OFFLINE_GUIDE_CATEGORY_LABELS[guide.category]).toBeTruthy();
    }
  });
});

describe("searchOfflineGuides", () => {
  it("returns all guides in catalog order when query is empty or whitespace", () => {
    expect(searchOfflineGuides("")).toEqual(OFFLINE_GUIDES);
    expect(searchOfflineGuides("   \t\n  ")).toEqual(OFFLINE_GUIDES);
    expect(searchOfflineGuides("", "all")).toEqual(OFFLINE_GUIDES);
  });

  it("filters by category when query is empty", () => {
    const localGuides = searchOfflineGuides("", "local-models");
    expect(localGuides.length).toBeGreaterThanOrEqual(2);
    expect(localGuides.every((guide) => guide.category === "local-models")).toBe(true);

    const securityGuides = searchOfflineGuides("", "security");
    expect(securityGuides.map((guide) => guide.id)).toEqual([
      "security-scan-precommit-patchline",
      "cowork-team-agents",
    ]);
  });

  it("scores title and keyword matches case-insensitively across topics", () => {
    expect(searchOfflineGuides("VRAM")[0]?.id).toBe("vram-memory-unload");
    expect(searchOfflineGuides("stakes guard")[0]?.id).toBe("local-models-jev-switching");
    expect(searchOfflineGuides("PATCHLINE")[0]?.id).toBe("security-scan-precommit-patchline");
    expect(searchOfflineGuides("dreaming")[0]?.id).toBe("morning-brief-nightly-dreaming");
    expect(searchOfflineGuides("tailscale")[0]?.id).toBe("remote-mobile-watch-connections");
    expect(searchOfflineGuides("0-token")[0]?.id).toBe("scheduled-tasks-precheck-gates");
    expect(searchOfflineGuides("self-healing")[0]?.id).toBe("live-preview-self-healing");
    expect(searchOfflineGuides("frosted glass")[0]?.id).toBe("appearance-themes-glass-backgrounds");
    expect(searchOfflineGuides("cmd+k")[0]?.id).toBe("quick-runs-effort-shortcuts");
    expect(searchOfflineGuides("persistent mode")[0]?.id).toBe("persistent-mode-alpha");
    expect(searchOfflineGuides("kokoro")[0]?.id).toBe("halo-desktop-control-voice");
    expect(searchOfflineGuides("guest worktree")[0]?.id).toBe("cowork-team-agents");
  });

  it("matches terms that appear inside steps and tips", () => {
    const sqliteMatches = searchOfflineGuides("SQLite");
    expect(sqliteMatches.some((guide) => guide.id === "troubleshooting-privacy-faq")).toBe(true);
    expect(sqliteMatches.some((guide) => guide.id === "quick-start-workspace-tour")).toBe(true);

    const airGappedMatches = searchOfflineGuides("air-gapped");
    expect(airGappedMatches.length).toBeGreaterThanOrEqual(1);

    const swapMatches = searchOfflineGuides("swap thrashing");
    expect(swapMatches[0]?.id).toBe("vram-memory-unload");
  });

  it("applies multi-token AND filtering and combines with category filter", () => {
    const narrowMatches = searchOfflineGuides("apple silicon unload");
    expect(narrowMatches.map((guide) => guide.id)).toEqual(["vram-memory-unload"]);

    // Tokens that only exist in disjoint guides should return no match.
    expect(searchOfflineGuides("patchline frosted")).toEqual([]);

    // Category constraint prevents matches outside the selected category.
    expect(searchOfflineGuides("tailscale", "security")).toEqual([]);
    expect(searchOfflineGuides("tailscale", "remote-mobile").map((guide) => guide.id)).toEqual([
      "remote-mobile-watch-connections",
    ]);
  });

  it("accurately documents Scheduled Tasks schedules and Workshop UI Pre-Commit Gate scope", () => {
    const scheduledGuide = OFFLINE_GUIDES.find(
      (guide) => guide.id === "scheduled-tasks-precheck-gates",
    );
    expect(scheduledGuide).toBeDefined();
    const scheduledBlob = [
      scheduledGuide!.summary,
      ...scheduledGuide!.keywords,
      ...scheduledGuide!.steps,
      ...(scheduledGuide!.tips ?? []),
    ]
      .join(" ")
      .toLowerCase();
    expect(scheduledBlob).not.toContain("cron");
    expect(scheduledBlob).not.toContain("task logs");
    expect(scheduledBlob).toContain("gate skipped");
    expect(scheduledBlob).toContain("terminal:operate");

    const securityGuide = OFFLINE_GUIDES.find(
      (guide) => guide.id === "security-scan-precommit-patchline",
    );
    expect(securityGuide).toBeDefined();
    const precommitStep = securityGuide!.steps[1] ?? "";
    expect(precommitStep).toContain("Workshop UI commits");
    expect(precommitStep).toContain('scope: "changes"');
    expect(precommitStep).toContain("CLI `git commit`");

    // Ensure v1.6.7+ UI accuracy: no obsolete effort pill bar or misnamed settings route.
    const allBlob = OFFLINE_GUIDES.flatMap((g) => [
      g.title,
      g.summary,
      ...g.steps,
      ...(g.tips ?? []),
    ]).join(" ");
    expect(allBlob).not.toContain("Quick / Think / Deep effort presets");
    expect(allBlob).not.toContain("Settings > Local Compute");
    expect(allBlob).toContain("Settings > Local models");
  });
});
