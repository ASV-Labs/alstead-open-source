import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimeProgress,
} from "./pinnedRuntime.ts";
import type { ReleaseSource } from "./publicConfig.ts";

// Every install fetches the release archive, checks it against SHA256SUMS,
// and unpacks it with tar. The fake client serves both files; the fake runner
// stands in for tar and drops the executable where extraction would.
const version = "1.2.3";
const archiveName = `alstead-${version}-linux-x64.tar.gz`;
const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveHex = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );
const validChecksums = archiveHex(archiveBytes).pipe(
  Effect.map((hex) => `${hex}  ${archiveName}\n`),
);
const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

// The release's signing key. Its SHA256SUMS.sig is what makes the sums trustworthy.
const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
type WebCryptoKey = Parameters<typeof crypto.subtle.exportKey>[1];
interface SigningKey {
  readonly publicKey: WebCryptoKey;
  readonly privateKey: WebCryptoKey;
}
const generateSigningKey = async (): Promise<SigningKey> => {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in keys) || !("publicKey" in keys)) {
    throw new Error("expected an Ed25519 key pair");
  }
  return keys as SigningKey;
};
const releaseKey = await generateSigningKey();
const otherKey = await generateSigningKey();
const publicKeyOf = async (keys: SigningKey) =>
  toBase64(await crypto.subtle.exportKey("spki", keys.publicKey));
const signWith = (keys: SigningKey, text: string) =>
  Effect.promise(() =>
    crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(text)),
  ).pipe(Effect.map((signature) => `${toBase64(signature)}\n`));
const releaseSource: ReleaseSource = {
  baseUrl: "https://releases.example/download",
  signingPublicKeys: await publicKeyOf(releaseKey),
  requireSignature: true,
};
const releaseHttpClient = (
  checksums: string,
  requests: string[] = [],
  options: { readonly signature?: string; readonly signedBy?: SigningKey } = {},
) =>
  HttpClient.make((request) => {
    requests.push(request.url);
    if (request.url.endsWith("/SHA256SUMS.sig")) {
      return (
        options.signature === undefined
          ? signWith(options.signedBy ?? releaseKey, checksums)
          : Effect.succeed(options.signature)
      ).pipe(Effect.map((body) => HttpClientResponse.fromWeb(request, new Response(body))));
    }
    const body = request.url.endsWith("/SHA256SUMS") ? checksums : archiveBytes;
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
  });
const extractingRunner = (fs: FileSystem.FileSystem, path: Path.Path, commands: string[] = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs
          .writeFileString(path.join(stagingDir, "alstead"), "#!/bin/sh\n")
          .pipe(Effect.orDie);
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

it.layer(NodeServices.layer)("ensurePinnedRuntimeInstalled", (it) => {
  it.effect("installs the verified release archive as the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-" });
      const requests: string[] = [];
      const commands: string[] = [];
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        releaseSource,
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "alstead"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `https://releases.example/download/v${version}/SHA256SUMS`,
        `https://releases.example/download/v${version}/SHA256SUMS.sig`,
        `https://releases.example/download/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "alstead-runtime-archive")));
    }),
  );

  it.effect.each([true, false])(
    "reports bytes before completion, then verifies and extracts (known size: %s)",
    (knownSize) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-" });
        const firstChunk = yield* Deferred.make<void>();
        let archiveController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const checksums = yield* validChecksums;
        const signature = yield* signWith(releaseKey, checksums);
        const progress: PinnedRuntimeProgress[] = [];
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url.endsWith("/SHA256SUMS.sig")
                ? new Response(signature)
                : request.url.endsWith("/SHA256SUMS")
                  ? new Response(checksums)
                  : new Response(
                      new ReadableStream({
                        start(controller) {
                          archiveController = controller;
                          controller.enqueue(archiveBytes.slice(0, 4));
                        },
                      }),
                      {
                        headers: knownSize ? { "content-length": String(archiveBytes.length) } : {},
                      },
                    ),
            ),
          ),
        );
        const install = yield* ensurePinnedRuntimeInstalled({
          releaseSource,
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: client,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
          onProgress: (event) => {
            progress.push(event);
            if (event.stage === "download" && event.received === 4) {
              Deferred.doneUnsafe(firstChunk, Effect.void);
            }
          },
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(firstChunk);
        assert.deepEqual(progress.at(-1), {
          stage: "download",
          received: 4,
          total: knownSize ? archiveBytes.length : undefined,
        });
        assert.isFalse(progress.some((event) => event.stage === "extract"));
        assert.isDefined(archiveController);
        archiveController!.enqueue(archiveBytes.slice(4));
        archiveController!.close();
        const installed = yield* Fiber.join(install);
        assert.deepEqual(progress.slice(-4), [
          { stage: "download", received: archiveBytes.length, total: archiveBytes.length },
          { stage: "verify" },
          { stage: "extract" },
          { stage: "validate" },
        ]);
        assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      }),
  );

  it.effect("cleans up an interrupted download without reporting verification or extraction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-failed-" });
      const checksums = yield* validChecksums;
      const signature = yield* signWith(releaseKey, checksums);
      const progress: PinnedRuntimeProgress[] = [];
      let cancelled = false;
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/SHA256SUMS.sig")
              ? new Response(signature)
              : request.url.endsWith("/SHA256SUMS")
                ? new Response(checksums)
                : new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.enqueue(archiveBytes.slice(0, 4));
                      },
                      cancel() {
                        cancelled = true;
                      },
                    }),
                  ),
          ),
        ),
      );
      const firstChunk = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: client,
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate an interrupted archive"),
        onProgress: (event) => {
          progress.push(event);
          if (event.stage === "download" && event.received === 4)
            Deferred.doneUnsafe(firstChunk, Effect.void);
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstChunk);
      yield* Fiber.interrupt(install);
      assert.deepEqual(progress.at(-1), { stage: "download", received: 4, total: undefined });
      assert.isTrue(progress.every((event) => event.stage === "download"));
      assert.isTrue(cancelled);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-bad-" });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(`${"0".repeat(64)}  ${archiveName}\n`),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unverified archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "verifying the t3 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  // The download server is not trusted: SHA256SUMS counts only once the release
  // key's signature over it verifies, and no archive is fetched before that.
  const installWith = (
    httpClient: HttpClient.HttpClient,
    source: ReleaseSource | undefined = releaseSource,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-signed-" });
      const commands: string[] = [];
      const result = yield* ensurePinnedRuntimeInstalled({
        releaseSource: source,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient,
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.void,
      }).pipe(Effect.result);
      // The step a failed install stopped at, or null when it succeeded.
      const failedStep =
        result._tag === "Failure" && isPinnedRuntimeInstallError(result.failure)
          ? result.failure.step
          : null;
      return { result, failedStep, commands };
    });

  it.effect("refuses checksums signed by a key this build does not trust", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const client = releaseHttpClient(yield* validChecksums, requests, { signedBy: otherKey });
      const { failedStep, commands } = yield* installWith(client);
      assert.equal(failedStep, "verifying the signature of the t3 release checksums");
      assert.isFalse(requests.some((url) => url.endsWith(archiveName)));
      assert.deepEqual(commands, []);
    }),
  );

  it.effect("refuses checksums changed after they were signed", () =>
    Effect.gen(function* () {
      const signedChecksums = yield* validChecksums;
      const signature = yield* signWith(releaseKey, signedChecksums);
      // The server swaps in a digest for its own archive and keeps the old signature.
      const client = releaseHttpClient(`${"1".repeat(64)}  ${archiveName}\n`, [], { signature });
      const { failedStep } = yield* installWith(client);
      assert.equal(failedStep, "verifying the signature of the t3 release checksums");
    }),
  );

  it.effect("refuses a release without a signature, or with a malformed one", () =>
    Effect.gen(function* () {
      const checksums = yield* validChecksums;
      const unsigned = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/SHA256SUMS.sig")
              ? new Response("not found", { status: 404 })
              : new Response(request.url.endsWith("/SHA256SUMS") ? checksums : archiveBytes),
          ),
        ),
      );
      const missing = yield* installWith(unsigned);
      assert.equal(missing.failedStep, "downloading the t3 release checksums signature");
      const malformed = yield* installWith(
        releaseHttpClient(checksums, [], { signature: "not a signature\n" }),
      );
      assert.equal(malformed.failedStep, "verifying the signature of the t3 release checksums");
    }),
  );

  it.effect("downloads nothing from a source that needs a signature but has no key", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const { failedStep } = yield* installWith(
        releaseHttpClient(yield* validChecksums, requests),
        { ...releaseSource, signingPublicKeys: "" },
      );
      assert.match(failedStep ?? "", /^finding a release signing key/);
      assert.deepEqual(requests, []);
    }),
  );

  it.effect("accepts a release signed by any of several trusted keys", () =>
    Effect.gen(function* () {
      const client = releaseHttpClient(yield* validChecksums, [], { signedBy: otherKey });
      const { result } = yield* installWith(client, {
        ...releaseSource,
        signingPublicKeys: `${releaseSource.signingPublicKeys},${yield* Effect.promise(() => publicKeyOf(otherKey))}`,
      });
      assert.equal(result._tag, "Success");
    }),
  );

  it.effect("trusts an explicitly unsigned run-time source's checksums as before", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const { result } = yield* installWith(releaseHttpClient(yield* validChecksums, requests), {
        baseUrl: "https://mirror.example/t3",
        signingPublicKeys: "",
        requireSignature: false,
      });
      assert.equal(result._tag, "Success");
      assert.isFalse(requests.some((url) => url.endsWith("/SHA256SUMS.sig")));
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      let validatedDirectory = "";

      const installed = yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validatedDirectory = staging.versionDir;
            assert.isFalse(yield* fs.exists(finalPaths.versionDir));
            assert.isTrue(yield* fs.exists(staging.entryPath));
          }).pipe(Effect.orDie),
      });

      assert.notEqual(validatedDirectory, finalPaths.versionDir);
      assert.deepEqual(installed, finalPaths);
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
    }),
  );

  it.effect("removes staging and leaves no final runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");

      yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () =>
          Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" })),
      }).pipe(Effect.flip);

      assert.isFalse(yield* fs.exists(finalPaths.versionDir));
      assert.deepEqual(
        (yield* fs.readDirectory(path.dirname(finalPaths.versionDir))).filter((entry) =>
          entry.startsWith(".staging-"),
        ),
        [],
      );
    }),
  );

  it.effect("replaces an incomplete pinned runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(finalPaths.versionDir, "partial"), "incomplete\n");

      yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.isFalse(yield* fs.exists(path.join(finalPaths.versionDir, "partial")));
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(finalPaths.entryPath), { recursive: true });
      yield* fs.writeFileString(finalPaths.entryPath, "broken\n");
      yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);

      let validations = 0;
      const requests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path),
        validate: (paths) =>
          Effect.gen(function* () {
            validations += 1;
            const source = yield* fs.readFileString(paths.entryPath).pipe(Effect.orDie);
            if (source === "broken\n") {
              return yield* new PinnedRuntimeInstallError({ step: "validating the runtime" });
            }
          }),
      }).pipe(Effect.flip);

      assert.equal(validations, 1);
      assert.deepEqual(requests, []);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "broken\n");
    }),
  );

  it.effect("removes staging when installation is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-interrupt-" });
      const started = yield* Deferred.make<void>();
      const runner = ProcessRunner.ProcessRunner.of({
        run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const install = yield* ensurePinnedRuntimeInstalled({
        releaseSource,
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner,
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);

      yield* Deferred.await(started);
      yield* Fiber.interrupt(install);
      const versionsDir = path.join(baseDir, "runtime", "versions");
      assert.deepEqual(yield* fs.readDirectory(versionsDir), []);
    }),
  );
});
