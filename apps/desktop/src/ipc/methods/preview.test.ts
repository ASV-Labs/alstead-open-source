// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewAutomationStatus,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as PreviewManager from "../../preview/Manager.ts";
import * as BrowserImport from "../../preview/BrowserImport/BrowserImport.ts";
import * as PreviewIpc from "./preview.ts";

const { fromPartition } = vi.hoisted(() => ({
  fromPartition: vi.fn(() => {
    throw new Error("Session can only be received when app is ready");
  }),
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  session: {
    fromPartition,
  },
  webContents: {
    fromId: vi.fn(() => null),
  },
}));

describe("preview IPC methods", () => {
  beforeEach(() => {
    fromPartition.mockClear();
  });

  it("does not access the Electron session while the module loads", async () => {
    await expect(import("./preview.ts")).resolves.toBeDefined();
    expect(fromPartition).not.toHaveBeenCalled();
  });

  it("derives distinct partition scopes when identifiers contain the delimiter", () => {
    const first = PreviewIpc.resolvePartitionScope("a", "b::c");
    const second = PreviewIpc.resolvePartitionScope("a::b", "c");

    expect(first).toEqual({ scope: '["a","b::c"]', persistent: true, namespace: "profile" });
    expect(second).toEqual({ scope: '["a::b","c"]', persistent: true, namespace: "profile" });
    expect(first.scope).not.toBe(second.scope);
  });

  it("preserves lone surrogates without collapsing them to replacement characters", () => {
    const highSurrogate = PreviewIpc.resolvePartitionScope("environment", "profile-\ud800");
    const lowSurrogate = PreviewIpc.resolvePartitionScope("environment", "profile-\udc00");
    const replacement = PreviewIpc.resolvePartitionScope("environment", "profile-�");

    expect(highSurrogate.scope).toBe('["environment","profile-\\ud800"]');
    expect(lowSurrogate.scope).toBe('["environment","profile-\\udc00"]');
    expect(highSurrogate.scope).not.toBe(lowSurrogate.scope);
    expect(highSurrogate.scope).not.toBe(replacement.scope);
    expect(lowSurrogate.scope).not.toBe(replacement.scope);
  });

  it("keeps the legacy default partition scope and incognito persistence", () => {
    expect(PreviewIpc.resolvePartitionScope("environment::legacy", undefined)).toEqual({
      scope: "environment::legacy",
      persistent: true,
    });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", DEFAULT_BROWSER_PROFILE_ID),
    ).toEqual({ scope: "environment::legacy", persistent: true });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", INCOGNITO_BROWSER_PROFILE_ID),
    ).toEqual({
      scope: '["environment::legacy","incognito"]',
      persistent: false,
      namespace: "profile",
    });
  });

  effectIt.effect("targets imports at the same partition tuple as the renderer", () => {
    const received: Array<Parameters<BrowserImport.BrowserImport["Service"]["importCookies"]>[0]> =
      [];
    const browserImport = BrowserImport.BrowserImport.of({
      listSources: Effect.succeed([]),
      importCookies: (input) =>
        Effect.sync(() => {
          received.push(input);
          return { imported: 0, skipped: 0, skippedDomains: [] };
        }),
    });
    const request = (environmentId: string, targetProfileId: string) =>
      PreviewIpc.importBrowserCookies.handler({
        environmentId,
        sourceId: "helium",
        sourceProfileDirectory: "Default",
        targetProfileId,
      });

    return Effect.gen(function* () {
      yield* request("a", "b");
      yield* request("a::b", DEFAULT_BROWSER_PROFILE_ID);

      expect(received[0]).toMatchObject(PreviewIpc.resolvePartitionScope("a", "b"));
      expect(received[1]).toMatchObject(
        PreviewIpc.resolvePartitionScope("a::b", DEFAULT_BROWSER_PROFILE_ID),
      );
      expect(received[0]?.namespace).toBe("profile");
      expect(received[1]?.namespace).toBeUndefined();
    }).pipe(Effect.provideService(BrowserImport.BrowserImport, browserImport));
  });

  effectIt.effect("rejects invalid webContents ids before resolving the preview service", () =>
    Effect.map(
      PreviewIpc.registerWebview
        .handler({ tabId: "tab-1", webContentsId: 0 })
        .pipe(Effect.provideService(PreviewManager.PreviewManager, null as never), Effect.exit),
      (exit) => {
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const error = Cause.findErrorOption(exit.cause);
        expect(Option.isSome(error) && Schema.isSchemaError(error.value)).toBe(true);
        expect(fromPartition).not.toHaveBeenCalled();
      },
    ),
  );

  it("keeps the public automation status tab id limit", () => {
    const encode = Schema.encodeUnknownSync(PreviewAutomationStatus);
    const tabId = "t".repeat(129);

    expect(() =>
      encode({
        available: false,
        visible: true,
        tabId,
        url: null,
        title: null,
        loading: false,
      }),
    ).toThrow();
  });

  it("confines artifact paths via realpath and blocks symlink escapes", async () => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-artifact-sec-"));
    try {
      const artifactDir = NodePath.join(tempRoot, "browser-artifacts");
      const outsideDir = NodePath.join(tempRoot, "outside");
      await NodeFSP.mkdir(artifactDir, { recursive: true });
      await NodeFSP.mkdir(outsideDir, { recursive: true });

      const validFile = NodePath.join(artifactDir, "shot.png");
      const outsideSecret = NodePath.join(outsideDir, "secret.txt");
      await NodeFSP.writeFile(validFile, "png-bytes");
      await NodeFSP.writeFile(outsideSecret, "top-secret");

      const escapeSymlink = NodePath.join(artifactDir, "escape.png");
      await NodeFSP.symlink(outsideSecret, escapeSymlink);

      const escapeDirSymlink = NodePath.join(artifactDir, "linked-dir");
      await NodeFSP.symlink(outsideDir, escapeDirSymlink);

      const intraSymlink = NodePath.join(artifactDir, "alias.png");
      await NodeFSP.symlink(validFile, intraSymlink);

      const expectedRealValid = await NodeFSP.realpath(validFile);
      expect(await PreviewManager.resolveConfinedArtifactPath(artifactDir, validFile)).toBe(
        expectedRealValid,
      );
      expect(
        await PreviewManager.resolveConfinedArtifactPath(
          artifactDir,
          NodePath.join(artifactDir, "..", "outside", "secret.txt"),
        ),
      ).toBeNull();
      expect(
        await PreviewManager.resolveConfinedArtifactPath(artifactDir, escapeSymlink),
      ).toBeNull();
      expect(
        await PreviewManager.resolveConfinedArtifactPath(
          artifactDir,
          NodePath.join(escapeDirSymlink, "secret.txt"),
        ),
      ).toBeNull();
      expect(
        await PreviewManager.resolveConfinedArtifactPath(artifactDir, intraSymlink),
      ).toBeNull();
      expect(
        await PreviewManager.resolveConfinedArtifactPath(artifactDir, `${validFile}\0.png`),
      ).toBeNull();
      expect(await PreviewManager.resolveConfinedArtifactPath(artifactDir, artifactDir)).toBeNull();
    } finally {
      await NodeFSP.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("Picture-in-Picture data URL enforces script-src 'none' with zero inline scripts (BLOCKER-5)", () => {
    const dataUrl = PreviewManager.buildPreviewPictureInPictureDataUrl();
    const html = decodeURIComponent(dataUrl.replace(/^data:text\/html;charset=utf-8,/, ""));
    expect(html).toContain("script-src 'none'");
    expect(html).not.toMatch(/script-src[^"]*unsafe-inline/i);
    expect(html).not.toMatch(/<script\b/i);
  });
});
