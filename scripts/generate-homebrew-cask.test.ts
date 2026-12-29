// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ARM64_SHA256_PLACEHOLDER,
  DEFAULT_HOMEBREW_DMG_BASE_URL,
  dmgArtifactFileName,
  generateHomebrewCask,
  HOMEBREW_CASK_RELATIVE_PATH,
  HomebrewCaskValidationError,
  renderHomebrewCask,
  X64_SHA256_PLACEHOLDER,
} from "./generate-homebrew-cask.ts";

const ARM_SHA = "a".repeat(64);
const X64_SHA = "b".repeat(64);

describe("generate-homebrew-cask", () => {
  it("matches the desktop build artifact DMG naming contract for arm64 and x64", () => {
    expect(dmgArtifactFileName("1.6.8", "arm64")).toBe("Alstead-Workshop-1.6.8-arm64.dmg");
    expect(dmgArtifactFileName("1.6.8", "x64")).toBe("Alstead-Workshop-1.6.8-x64.dmg");
  });

  it("renders a dual-arch Homebrew Cask formula with verified download URLs", () => {
    const rendered = renderHomebrewCask({
      version: "1.6.8",
      arm64Sha256: ARM_SHA.toUpperCase(),
      x64Sha256: X64_SHA,
    });

    expect(rendered).toContain('cask "alstead-workshop" do');
    expect(rendered).toContain('arch arm: "arm64", intel: "x64"');
    expect(rendered).toContain('version "1.6.8"');
    expect(rendered).toContain(`sha256 arm: "${ARM_SHA}",`);
    expect(rendered).toContain(`intel: "${X64_SHA}"`);
    expect(rendered).toContain(
      `url "${DEFAULT_HOMEBREW_DMG_BASE_URL}/Alstead-Workshop-#{version}-#{arch}.dmg"`,
    );
    expect(rendered).toContain('app "Alstead Workshop.app"');
  });

  it("rejects placeholder digests unless allowPlaceholders is enabled and rejects invalid inputs", () => {
    expect(() =>
      renderHomebrewCask({
        version: "1.6.8",
        arm64Sha256: ARM64_SHA256_PLACEHOLDER,
        x64Sha256: X64_SHA256_PLACEHOLDER,
      }),
    ).toThrow(HomebrewCaskValidationError);

    expect(() =>
      renderHomebrewCask({
        version: "not-a-semver",
        arm64Sha256: ARM_SHA,
        x64Sha256: X64_SHA,
      }),
    ).toThrow(HomebrewCaskValidationError);

    expect(() =>
      renderHomebrewCask({
        version: "1.6.8",
        arm64Sha256: ARM_SHA,
        x64Sha256: X64_SHA,
        baseUrl: "http://insecure.example.com/updates",
      }),
    ).toThrow(HomebrewCaskValidationError);
  });

  it.effect("keeps release/homebrew/alstead-workshop.rb aligned with desktop version", () =>
    Effect.gen(function* () {
      const repoRoot = NodePath.resolve(import.meta.dirname, "..");
      const result = yield* generateHomebrewCask({
        rootDir: repoRoot,
        allowPlaceholders: true,
        check: true,
      });
      assert.isFalse(result.changed);
      assert.strictEqual(result.outPath, NodePath.join(repoRoot, HOMEBREW_CASK_RELATIVE_PATH));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("computes SHA-256 digests directly from arm64 and x64 DMG artifacts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "homebrew-cask-test-" });
      const desktopDir = path.join(tempRoot, "apps", "desktop");
      yield* fs.makeDirectory(desktopDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(desktopDir, "package.json"),
        JSON.stringify({ version: "1.6.8" }),
      );

      const armDmg = path.join(tempRoot, dmgArtifactFileName("1.6.8", "arm64"));
      const x64Dmg = path.join(tempRoot, dmgArtifactFileName("1.6.8", "x64"));
      const armBytes = new TextEncoder().encode("arm64-dmg-bytes");
      const x64Bytes = new TextEncoder().encode("x64-dmg-bytes");
      yield* fs.writeFile(armDmg, armBytes);
      yield* fs.writeFile(x64Dmg, x64Bytes);

      const expectedArmSha = NodeCrypto.createHash("sha256").update(armBytes).digest("hex");
      const expectedX64Sha = NodeCrypto.createHash("sha256").update(x64Bytes).digest("hex");

      const generated = yield* generateHomebrewCask({
        rootDir: tempRoot,
        arm64DmgPath: armDmg,
        x64DmgPath: x64Dmg,
      });
      assert.isTrue(generated.changed);
      expect(generated.contents).toContain(`sha256 arm: "${expectedArmSha}",`);
      expect(generated.contents).toContain(`intel: "${expectedX64Sha}"`);

      const verified = yield* generateHomebrewCask({
        rootDir: tempRoot,
        arm64Sha256: expectedArmSha,
        x64Sha256: expectedX64Sha,
        check: true,
      });
      assert.isFalse(verified.changed);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
