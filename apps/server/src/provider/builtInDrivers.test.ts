// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  ANTIGRAVITY_INCLUDED,
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  EXCLUDED_ACP_REGISTRY_AGENT_IDS,
} from "./builtInDrivers.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");

describe("builtInDrivers Antigravity availability", () => {
  it("includes Antigravity driver, usage reader, and antigravity-acp by default", () => {
    expect(ANTIGRAVITY_INCLUDED).toBe(true);
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "antigravity")).toBe(true);
    expect(BUILT_IN_USAGE_DRIVERS.some((driver) => driver.driverKind === "antigravity")).toBe(true);
    expect(EXCLUDED_ACP_REGISTRY_AGENT_IDS).not.toContain("antigravity-acp");
  });

  it("includes Antigravity by default in packaged server and web Vite configs unless ALSTEAD_BUILD_ANTIGRAVITY=0", () => {
    const serverViteConfig = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, "apps/server/vite.config.ts"),
      "utf8",
    );
    const webViteConfig = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, "apps/web/vite.config.ts"),
      "utf8",
    );

    expect(serverViteConfig).toContain(
      '__ALSTEAD_BUILD_ANTIGRAVITY__: JSON.stringify(repoEnv.ALSTEAD_BUILD_ANTIGRAVITY !== "0")',
    );
    expect(webViteConfig).toContain('repoEnv.ALSTEAD_BUILD_ANTIGRAVITY !== "0"');
  });
});
