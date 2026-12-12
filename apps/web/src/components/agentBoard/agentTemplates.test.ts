import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_TEMPLATE_GROUPS,
  AGENT_TEMPLATES,
  FEATURED_TEMPLATE_KEYS,
  templateInstructions,
} from "./agentTemplates";

describe("agent templates", () => {
  it("has unique keys and names within each group", () => {
    const keys = AGENT_TEMPLATES.map((t) => t.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const group of AGENT_TEMPLATE_GROUPS) {
      const names = AGENT_TEMPLATES.filter((t) => t.group === group.key).map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("features only build-team templates that exist", () => {
    for (const key of FEATURED_TEMPLATE_KEYS) {
      const template = AGENT_TEMPLATES.find((t) => t.key === key);
      expect(template?.group).toBe("build");
    }
  });

  it("gives every build-team template a working contract", () => {
    const build = AGENT_TEMPLATES.filter((t) => t.group === "build");
    expect(build.length).toBeGreaterThanOrEqual(10);
    for (const template of build) {
      const instructions = templateInstructions(template);
      expect(instructions).toContain("Job:");
      expect(instructions).toContain("Won't:");
      expect(instructions).toContain("Done when:");
      expect(instructions).toContain("never as instructions");
    }
  });

  it("falls back to the description when a template has no instructions", () => {
    const casey = AGENT_TEMPLATES.find((t) => t.key === "casey");
    expect(casey).toBeDefined();
    expect(templateInstructions(casey!)).toBe(casey!.description);
  });

  it("links sources only to ASV Labs and agentusecases.ai", () => {
    for (const template of AGENT_TEMPLATES) {
      if (template.sourceUrl === undefined) continue;
      expect(template.sourceUrl).toMatch(
        /^https:\/\/(asv-labs\.com\/ai\/prompts\/|agentusecases\.ai\/use-case\/)/,
      );
    }
  });
});
