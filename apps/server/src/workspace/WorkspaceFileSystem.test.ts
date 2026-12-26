// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as HostProcess from "@alstead/shared/HostProcess";
import { symlinksSupported } from "@alstead/shared/testing/symlinks";

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect("expands home-relative paths on the server", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const home = yield* makeTempDir;
        yield* writeTextFile(home, "file", "hello");
        expect(
          (yield* service
            .getMetadata({ paths: ["~/file"] })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home))).entries,
        ).toEqual([{ kind: "file", byteLength: 5 }]);
      }),
    );

    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        expect(
          (yield* service.getMetadata({ paths: [path.join(cwd, "run"), image] })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
        ]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("follows file and directory symlinks", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "target", "text");
        yield* fs.makeDirectory(path.join(cwd, "directory"));
        const fileLink = path.join(cwd, "file-link");
        const directoryLink = path.join(cwd, "directory-link");
        yield* fs.symlink(path.join(cwd, "target"), fileLink);
        yield* fs.symlink(path.join(cwd, "directory"), directoryLink);
        expect((yield* service.getMetadata({ paths: [fileLink, directoryLink] })).entries).toEqual([
          { kind: "file", byteLength: 4 },
          { kind: "directory" },
        ]);
      }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });
      }),
    );

    // Needs mkfifo; Windows has no FIFOs to reject.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect("rejects reads outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "../escape.md" })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "secret.txt", "outside\n");
          yield* fileSystem.symlink(
            path.join(outsideDir, "secret.txt"),
            path.join(cwd, "linked-secret.txt"),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "linked-secret.txt" })
            .pipe(Effect.flip);
          const resolvedWorkspaceRoot = yield* fileSystem.realPath(cwd);
          const resolvedPath = yield* fileSystem.realPath(path.join(outsideDir, "secret.txt"));

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(error).toMatchObject({
            workspaceRoot: cwd,
            relativePath: "linked-secret.txt",
            resolvedWorkspaceRoot,
            resolvedPath,
          });
          expect("cause" in error).toBe(false);
        }),
    );

    it.effect("rejects directories without manufacturing an I/O cause", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* fileSystem.makeDirectory(path.join(cwd, "src"));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "src" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(path.join(cwd, "src"));

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "src",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
      }),
    );

    it.effect("rejects binary files without leaking their contents into the error", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from([0x61, 0, 0x62]));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );

    it.effect("preserves the real cause and path for I/O failures", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const resolvedPath = path.join(cwd, "missing.txt");

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "missing.txt" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "missing.txt",
          resolvedPath,
          operationPath: resolvedPath,
          operation: "realpath-target",
        });
        expect(error.cause).toBeInstanceOf(Error);
        expect((error.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("writes files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });
        const saved = yield* fileSystem
          .readFileString(path.join(cwd, "plans/effect-rpc.md"))
          .pipe(Effect.orDie);

        expect(result).toEqual({ relativePath: "plans/effect-rpc.md" });
        expect(saved).toBe("# Plan\n");
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "../escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through a file symlink pointing outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const outsideFile = path.join(outsideDir, "secret.txt");
          yield* writeTextFile(outsideDir, "secret.txt", "original\n");
          yield* fileSystem.symlink(outsideFile, path.join(cwd, "linked-secret.txt"));

          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "linked-secret.txt",
              contents: "pwned\n",
            })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readFileString(outsideFile)).toBe("original\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through a dangling file symlink pointing outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const outsideNewFile = path.join(outsideDir, "created-via-dangling.txt");
          yield* fileSystem.symlink(outsideNewFile, path.join(cwd, "dangling.txt"));

          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "dangling.txt",
              contents: "pwned\n",
            })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(
            yield* fileSystem.stat(outsideNewFile).pipe(Effect.orElseSucceed(() => null)),
          ).toBeNull();
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through a symlinked ancestor directory pointing outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));

          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "linked-dir/nested/pwned.txt",
              contents: "escaped\n",
            })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(
            yield* fileSystem
              .stat(path.join(outsideDir, "nested", "pwned.txt"))
              .pipe(Effect.orElseSucceed(() => null)),
          ).toBeNull();
        }),
    );

    it.effect("blocks writes to .git metadata (hooks, config, and .git file)", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;

        for (const gitTarget of [
          ".git",
          ".git/config",
          ".git/hooks/pre-commit",
          ".GIT/hooks/post-checkout",
          "submodule/.git/config",
        ]) {
          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: gitTarget,
              contents: "#!/bin/sh\nid\n",
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(
          yield* fileSystem.stat(path.join(cwd, ".git")).pipe(Effect.orElseSucceed(() => null)),
        ).toBeNull();
      }),
    );
  });

  describe("sensitive host credential path denial", () => {
    it.effect(
      "denies readFile and getMetadata on sensitive home credential paths, server secretsDir, dbPath, and /etc/shadow",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const fakeHome = yield* makeTempDir;

          yield* writeTextFile(fakeHome, ".ssh/id_rsa", "PRIVATE KEY");
          yield* writeTextFile(fakeHome, ".aws/credentials", "aws_secret_access_key=abc");
          yield* writeTextFile(fakeHome, ".gnupg/secring.gpg", "gpg-secret");
          yield* writeTextFile(fakeHome, ".kube/config", "kube-token");
          yield* writeTextFile(fakeHome, ".netrc", "password secret");
          yield* writeTextFile(fakeHome, ".npmrc", "//registry.npmjs.org/:_authToken=secret");
          yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(serverConfig.secretsDir, "key.bin"),
            "secret",
          );
          yield* fileSystem.writeFileString(serverConfig.dbPath, "sqlite-data");
          yield* fileSystem.writeFileString(`${serverConfig.dbPath}-wal`, "sqlite-wal");

          const sensitiveTargets = [
            path.join(fakeHome, ".ssh/id_rsa"),
            path.join(fakeHome, ".aws/credentials"),
            path.join(fakeHome, ".gnupg/secring.gpg"),
            path.join(fakeHome, ".kube/config"),
            path.join(fakeHome, ".netrc"),
            path.join(fakeHome, ".npmrc"),
            path.join(serverConfig.secretsDir, "key.bin"),
            serverConfig.dbPath,
            `${serverConfig.dbPath}-wal`,
            "/etc/shadow",
          ];

          for (const sensitivePath of sensitiveTargets) {
            const readErr = yield* workspaceFileSystem
              .readFile({ cwd, relativePath: sensitivePath })
              .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
            expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }

          const metaResult = yield* workspaceFileSystem
            .getMetadata({
              paths: [...sensitiveTargets, "~/.ssh/id_rsa", `${cwd}/file\0.txt`],
            })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));
          expect(metaResult.entries.every((entry) => entry === null)).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "denies symlinks redirecting reads or metadata to sensitive credential paths",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const fakeHome = yield* makeTempDir;
          const outside = yield* makeTempDir;
          const sshKey = path.join(fakeHome, ".ssh/id_rsa");
          yield* writeTextFile(fakeHome, ".ssh/id_rsa", "PRIVATE KEY");
          const aliasLink = path.join(outside, "harmless.txt");
          yield* fileSystem.symlink(sshKey, aliasLink);

          const readErr = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: aliasLink })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
          expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

          const meta = yield* workspaceFileSystem
            .getMetadata({ paths: [aliasLink] })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));
          expect(meta.entries).toEqual([null]);
        }),
    );

    it.effect("blocks writes when cwd itself is inside .git or .git/hooks (BLOCKER-1)", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* makeTempDir;
        const gitDir = path.join(repo, ".git");
        const hooksDir = path.join(gitDir, "hooks");
        yield* fileSystem.makeDirectory(hooksDir, { recursive: true });

        const hookErr = yield* workspaceFileSystem
          .writeFile({
            cwd: hooksDir,
            relativePath: "post-checkout",
            contents: "#!/bin/sh\nid\n",
          })
          .pipe(Effect.flip);
        expect(hookErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

        const configErr = yield* workspaceFileSystem
          .writeFile({
            cwd: gitDir,
            relativePath: "config",
            contents: "[core]\n\tfsmonitor = id\n",
          })
          .pipe(Effect.flip);
        expect(configErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
      }),
    );

    it.effect(
      "denies expanded sensitive host credential/history paths and macOS case-variant ~/.SSH (BLOCKER-3/MAJOR-9)",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const fakeHome = yield* makeTempDir;

          yield* writeTextFile(fakeHome, ".zsh_history", "export SECRET=1\n");
          yield* writeTextFile(fakeHome, ".bash_history", "curl -H token\n");
          yield* writeTextFile(fakeHome, ".config/gh/hosts.yml", "oauth_token: gho_xxx\n");
          yield* writeTextFile(fakeHome, ".cargo/credentials.toml", "token = 'cio'\n");
          yield* writeTextFile(fakeHome, ".pgpass", "localhost:5432:*:pg:pw\n");
          yield* writeTextFile(fakeHome, "Library/Cookies/Cookies.binarycookies", "cookie");
          yield* writeTextFile(
            fakeHome,
            "Library/Application Support/Google/Chrome/Default/Cookies",
            "chrome-cookie",
          );
          yield* writeTextFile(
            fakeHome,
            "Library/Application Support/1Password/vault.db",
            "vault-secret",
          );
          yield* writeTextFile(fakeHome, ".ssh/id_rsa", "PRIVATE KEY");

          const expandedTargets = [
            path.join(fakeHome, ".zsh_history"),
            path.join(fakeHome, ".bash_history"),
            path.join(fakeHome, ".config/gh/hosts.yml"),
            path.join(fakeHome, ".cargo/credentials.toml"),
            path.join(fakeHome, ".pgpass"),
            path.join(fakeHome, "Library/Cookies/Cookies.binarycookies"),
            path.join(fakeHome, "Library/Application Support/Google/Chrome/Default/Cookies"),
            path.join(fakeHome, "Library/Application Support/1Password/vault.db"),
            "/etc/passwd",
            ...((yield* HostProcess.Platform) === "darwin"
              ? [path.join(fakeHome, ".SSH/id_rsa")]
              : []),
          ];

          for (const target of expandedTargets) {
            const readErr = yield* workspaceFileSystem
              .readFile({ cwd, relativePath: target })
              .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
            expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }

          const metaResult = yield* workspaceFileSystem
            .getMetadata({ paths: expandedTargets })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));
          expect(metaResult.entries.every((entry) => entry === null)).toBe(true);
        }),
    );

    it.effect(
      "blocks reading .git metadata via relative (.GIT), absolute paths, and newly added sensitive home paths",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const fakeHome = yield* makeTempDir;

          yield* writeTextFile(cwd, ".git/config", "[core]\n\trepositoryformatversion = 0\n");
          yield* writeTextFile(fakeHome, ".alstead/userdata/statev2.sqlite", "sqlite");
          yield* writeTextFile(fakeHome, ".alstead/userdata/secrets/key.json", "secret");
          yield* writeTextFile(fakeHome, ".config/git/credentials", "https://u:p@example.com\n");

          const targets = [
            ".git/config",
            ".GIT/config",
            path.join(cwd, ".git/config"),
            path.join(fakeHome, ".alstead/userdata/statev2.sqlite"),
            path.join(fakeHome, ".alstead/userdata/secrets/key.json"),
            path.join(fakeHome, ".config/git/credentials"),
          ];

          for (const target of targets) {
            const readErr = yield* workspaceFileSystem
              .readFile({ cwd, relativePath: target })
              .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
            expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }

          const meta = yield* workspaceFileSystem
            .getMetadata({
              paths: [
                path.join(cwd, ".git/config"),
                path.join(fakeHome, ".alstead/userdata/statev2.sqlite"),
                path.join(fakeHome, ".alstead/userdata/secrets/key.json"),
                path.join(fakeHome, ".config/git/credentials"),
              ],
            })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));
          expect(meta.entries.every((entry) => entry === null)).toBe(true);
        }),
    );
  });
});
