import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_FACE_COLORS,
  AGENT_FACE_PATHS,
  AGENT_FACE_SHAPES,
  AGENT_TEMPLATE_GROUPS,
  AGENT_TEMPLATES,
  FEATURED_TEMPLATE_KEYS,
  templateInstructions,
} from "./agentTemplates.ts";

describe("agentTemplates", () => {
  it("exposes all four vector face paths and signature palette colors", () => {
    expect(AGENT_FACE_SHAPES).toEqual(["blob", "square", "drop", "peak"]);
    for (const shape of AGENT_FACE_SHAPES) {
      expect(AGENT_FACE_PATHS[shape]).toBeTruthy();
    }
    expect(AGENT_FACE_COLORS.length).toBeGreaterThanOrEqual(6);
  });

  it("maintains unique template keys and valid featured keys", () => {
    const keys = AGENT_TEMPLATES.map((template) => template.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const group of AGENT_TEMPLATE_GROUPS) {
      const names = AGENT_TEMPLATES.filter((t) => t.group === group.key).map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
    }
    for (const featuredKey of FEATURED_TEMPLATE_KEYS) {
      const found = AGENT_TEMPLATES.find((t) => t.key === featuredKey);
      expect(found?.group).toBe("build");
    }
    const casey = AGENT_TEMPLATES.find((t) => t.key === "casey");
    expect(casey).toBeDefined();
    expect(templateInstructions(casey!)).toBe(casey!.description);
  });
});
