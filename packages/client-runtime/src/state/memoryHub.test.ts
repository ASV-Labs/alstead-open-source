import type { MemoryImportPreview, MemoryItem } from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildImportCommitInput, computeBrainMapNodes, filterMemoryItems } from "./memoryHub.ts";

describe("memoryHub client-runtime helpers", () => {
  it("computes Brain Map node lighting across all 4 categories", () => {
    const nodes = computeBrainMapNodes({
      categoryCounts: [
        { category: "identity", count: 4 },
        { category: "people", count: 0 },
        { category: "work", count: 2 },
        { category: "preferences", count: 1 },
      ],
    });
    expect(nodes).toHaveLength(4);
    expect(nodes.find((n) => n.category === "identity")?.lit).toBe(true);
    expect(nodes.find((n) => n.category === "identity")?.intensity).toBe(1);
    expect(nodes.find((n) => n.category === "people")?.lit).toBe(false);
    expect(nodes.find((n) => n.category === "work")?.hemisphere).toBe("right");
  });

  it("filters memory items by category, approval status, and search", () => {
    const now = "2026-12-30T00:00:00.000Z";
    const items: MemoryItem[] = [
      {
        id: "m1",
        category: "preferences",
        title: "Use Effect",
        content: "Prefer Effect layers",
        sourceKind: "manual",
        approved: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "m2",
        category: "work",
        title: "Draft note",
        content: "Unapproved item",
        sourceKind: "paste_import",
        approved: false,
        createdAt: now,
        updatedAt: now,
      },
    ];

    expect(filterMemoryItems(items, { approvedOnly: true })).toHaveLength(1);
    expect(filterMemoryItems(items, { category: "work" })).toHaveLength(1);
    expect(filterMemoryItems(items, { search: "layers" }).map((i) => i.id)).toEqual(["m1"]);
  });

  it("builds MemoryHubCommitImportInput from selected and edited candidates", () => {
    const preview: MemoryImportPreview = {
      importId: "imp_1",
      format: "claude",
      conversationCount: 2,
      candidates: [
        {
          tempId: "c1",
          category: "identity",
          title: "Role",
          content: "Engineer",
          rationale: "Signal",
        },
        {
          tempId: "c2",
          category: "preferences",
          title: "Style",
          content: "Terse",
          rationale: "Signal",
        },
      ],
    };

    const selected = new Set(["c2"]);
    const overrides = new Map([["c2", { title: "Preferred style", content: "Terse TypeScript" }]]);
    const commitInput = buildImportCommitInput(preview, selected, overrides);
    expect(commitInput.importId).toBe("imp_1");
    expect(commitInput.accepted).toEqual([
      {
        tempId: "c2",
        category: "preferences",
        title: "Preferred style",
        content: "Terse TypeScript",
      },
    ]);
  });
});
