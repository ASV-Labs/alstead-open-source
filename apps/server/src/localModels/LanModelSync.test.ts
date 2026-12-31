// @effect-diagnostics nodeBuiltinImport:off - Tests real temp OLLAMA_MODELS dirs and loopback HTTP LAN sync server.
// @effect-diagnostics globalDate:off globalTimers:off globalFetchInEffect:off - Uses wall-clock polling and direct loopback fetch against test HTTP server.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpServerRequest } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LanModelSync from "./LanModelSync.ts";

const sourceEnvId = EnvironmentId.make("env-source-mac");
const targetEnvId = EnvironmentId.make("env-target-linux");

function mockEnvLayer(environmentId: EnvironmentId, label: string) {
  const descriptor: ExecutionEnvironmentDescriptor = {
    environmentId,
    label,
    platform: { os: "darwin", arch: "arm64", machine: "mac-studio" },
    serverVersion: "1.6.8",
    orchestrationProtocolVersion: 2,
    contractVersion: 1,
    capabilities: { repositoryIdentity: true },
  };
  return Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.succeed(descriptor),
  });
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

async function createTempOllamaModelsFixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-lan-sync-test-"));
  const modelsDir = NodePath.join(root, "models");
  const blobsDir = NodePath.join(modelsDir, "blobs");
  const manifestDir = NodePath.join(
    modelsDir,
    "manifests",
    "registry.ollama.ai",
    "library",
    "qwen3",
  );
  await NodeFSP.mkdir(blobsDir, { recursive: true });
  await NodeFSP.mkdir(manifestDir, { recursive: true });

  const configBytes = Buffer.from(JSON.stringify({ model_format: "gguf", arch: "qwen3" }), "utf8");
  const configHex = sha256Hex(configBytes);
  const layerBytes = Buffer.from("GGUF-FAKE-WEIGHTS-PAYLOAD-1234567890", "utf8");
  const layerHex = sha256Hex(layerBytes);

  await NodeFSP.writeFile(NodePath.join(blobsDir, `sha256-${configHex}`), configBytes);
  await NodeFSP.writeFile(NodePath.join(blobsDir, `sha256-${layerHex}`), layerBytes);

  // Extra unrelated blob belonging to another model (must not be reachable with qwen3:8b token)
  const otherBytes = Buffer.from("SECRET-OTHER-MODEL-BLOB", "utf8");
  const otherHex = sha256Hex(otherBytes);
  await NodeFSP.writeFile(NodePath.join(blobsDir, `sha256-${otherHex}`), otherBytes);

  const manifestJson = {
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: {
      mediaType: "application/vnd.docker.container.image.v1+json",
      digest: `sha256:${configHex}`,
      size: configBytes.byteLength,
    },
    layers: [
      {
        mediaType: "application/vnd.ollama.image.model",
        digest: `sha256:${layerHex}`,
        size: layerBytes.byteLength,
      },
    ],
  };
  await NodeFSP.writeFile(NodePath.join(manifestDir, "8b"), JSON.stringify(manifestJson), "utf8");

  return {
    root,
    modelsDir,
    blobsDir,
    configHex,
    layerHex,
    otherHex,
    layerBytes,
    cleanup: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}

const waitForPullCompletion = (
  sync: LanModelSync.LanModelSync["Service"],
  tag: string,
  timeoutMs = 5_000,
) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const list = yield* sync.getPeerPullStatus({ tag });
      const item = list.pulls[0];
      if (item && (item.status === "completed" || item.status === "failed")) {
        return item;
      }
      yield* Effect.sleep("20 millis");
    }
    throw new Error(`Timed out waiting for pull status of ${tag}`);
  });

it.effect("mints 10-minute tag-scoped HMAC tokens and rejects tampered or expired tokens", () =>
  Effect.gen(function* () {
    const sync = yield* LanModelSync.makeWith({
      secret: new Uint8Array(32).fill(7),
    });

    const issued = yield* sync.issueLanSyncToken("qwen3:8b");
    expect(issued.tag).toBe("qwen3:8b");
    expect(issued.manifestPath).toBe("/api/local-models/lan-sync/manifest?tag=qwen3%3A8b");

    // Valid for matching tag
    const valid = yield* sync.verifyLanSyncToken(issued.token, "qwen3:8b");
    expect(valid?.tag).toBe("qwen3:8b");

    // Rejected for different tag
    expect(yield* sync.verifyLanSyncToken(issued.token, "gemma4:26b")).toBeNull();

    // Rejected when tampered
    const tampered = `${issued.token.slice(0, -1)}${issued.token.endsWith("A") ? "B" : "A"}`;
    expect(yield* sync.verifyLanSyncToken(tampered, "qwen3:8b")).toBeNull();

    // Expires after 10 minutes
    yield* TestClock.adjust(LanModelSync.LAN_SYNC_TOKEN_TTL_MS + 1);
    expect(yield* sync.verifyLanSyncToken(issued.token, "qwen3:8b")).toBeNull();

    // Rejects unsafe tag names
    const badTag = yield* sync.issueLanSyncToken("../etc/passwd").pipe(Effect.flip);
    expect(badTag.code).toBe("invalid_tag");
  }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")), Effect.scoped),
);

it.effect(
  "enforces private-network & DNS-pinning invariants and blocks 169.254.0.0/16, public IPs, and DNS rebinding",
  () =>
    Effect.gen(function* () {
      const publicReject = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("https://example.com:3773", async () => [
          { address: "93.184.216.34", family: 4 },
        ]),
      );
      expect(publicReject.ok).toBe(false);

      const metadataReject = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("http://169.254.169.254:3773"),
      );
      expect(metadataReject.ok).toBe(false);

      const mappedMetadataReject = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("http://[::ffff:169.254.169.254]:3773"),
      );
      expect(mappedMetadataReject.ok).toBe(false);

      const dnsRebindMetadata = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("http://evil.local:3773", async () => [
          { address: "192.168.1.50", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ]),
      );
      expect(dnsRebindMetadata.ok).toBe(false);

      const dnsRebindPublic = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("http://studio.ts.net:3773", async () => [
          { address: "8.8.8.8", family: 4 },
        ]),
      );
      expect(dnsRebindPublic.ok).toBe(false);

      const tailscalePin = yield* Effect.promise(() =>
        LanModelSync.resolveAndPinPrivatePeer("https://studio.tail1234.ts.net:3773", async () => [
          { address: "100.64.10.5", family: 4 },
        ]),
      );
      expect(tailscalePin.ok).toBe(true);
      if (tailscalePin.ok) {
        expect(tailscalePin.endpoint.pinnedIp).toBe("100.64.10.5");
        expect(tailscalePin.endpoint.hostHeader).toBe("studio.tail1234.ts.net:3773");
      }
    }),
);

it.effect("rejects symlinks in OLLAMA_MODELS when inspecting local manifests", () =>
  Effect.gen(function* () {
    const fixture = yield* Effect.acquireRelease(
      Effect.promise(() => createTempOllamaModelsFixture()),
      (f) => Effect.promise(() => f.cleanup()),
    );

    const symlinkTarget = NodePath.join(fixture.root, "outside.bin");
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(symlinkTarget, "outside");
      await NodeFSP.unlink(NodePath.join(fixture.blobsDir, `sha256-${fixture.layerHex}`));
      await NodeFSP.symlink(
        symlinkTarget,
        NodePath.join(fixture.blobsDir, `sha256-${fixture.layerHex}`),
      );
    });

    const sync = yield* LanModelSync.makeWith({
      ollamaModelsDir: fixture.modelsDir,
      secret: new Uint8Array(32).fill(9),
    });

    const err = yield* sync.inspectLocalManifest("qwen3:8b").pipe(Effect.flip);
    expect(err.code).toBe("blob_not_found");
  }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")), Effect.scoped),
);

it.live(
  "serves authenticated manifest & blobs and completes end-to-end DNS-pinned SHA-256 peer sync into Ollama",
  () =>
    Effect.gen(function* () {
      const sourceFixture = yield* Effect.acquireRelease(
        Effect.promise(() => createTempOllamaModelsFixture()),
        (f) => Effect.promise(() => f.cleanup()),
      );
      const targetModelsDir = NodePath.join(sourceFixture.root, "target-models");

      const sourceSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: sourceFixture.modelsDir,
        secret: new Uint8Array(32).fill(11),
      }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")));

      const tokenResult = yield* sourceSync.issueLanSyncToken("qwen3:8b");
      const manifest = yield* sourceSync.inspectLocalManifest("qwen3:8b");

      // Spin up real loopback HTTP server hosting sourceSync's manifest & blob handlers
      const peerServer = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
              const server = NodeHttp.createServer(async (req, res) => {
                const url = new URL(req.url ?? "/", "http://127.0.0.1");
                const auth = req.headers.authorization;
                if (url.pathname === LanModelSync.LAN_SYNC_MANIFEST_PATH) {
                  const tag = url.searchParams.get("tag") ?? "";
                  if (auth !== `Bearer ${tokenResult.token}` || tag !== "qwen3:8b") {
                    res
                      .writeHead(403, { "content-type": "application/json" })
                      .end('{"error":"forbidden"}');
                    return;
                  }
                  res
                    .writeHead(200, { "content-type": "application/json" })
                    .end(JSON.stringify(manifest));
                  return;
                }
                if (url.pathname.startsWith(`${LanModelSync.LAN_SYNC_BLOB_PATH_PREFIX}/`)) {
                  const digestParam = decodeURIComponent(
                    url.pathname.slice(`${LanModelSync.LAN_SYNC_BLOB_PATH_PREFIX}/`.length),
                  );
                  if (auth !== `Bearer ${tokenResult.token}`) {
                    res.writeHead(403).end();
                    return;
                  }
                  const allowed = manifest.files.some(
                    (f) => f.relativePath === `blobs/${digestParam}`,
                  );
                  if (!allowed) {
                    res
                      .writeHead(403, { "content-type": "application/json" })
                      .end('{"error":"blob_not_in_tag"}');
                    return;
                  }
                  const bytes = await NodeFSP.readFile(
                    NodePath.join(sourceFixture.blobsDir, digestParam),
                  );
                  res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
                  return;
                }
                res.writeHead(404).end();
              });
              server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                if (!addr || typeof addr === "string") throw new Error("no port");
                resolve({
                  port: addr.port,
                  close: () => {
                    server.closeAllConnections();
                    server.close();
                  },
                });
              });
            }),
        ),
        (srv) => Effect.sync(srv.close),
      );

      // Verify blob scoping: token for qwen3:8b cannot fetch unrelated blob
      const unauthorizedBlobRes = yield* Effect.promise(() =>
        fetch(
          `http://127.0.0.1:${peerServer.port}${LanModelSync.LAN_SYNC_BLOB_PATH_PREFIX}/sha256-${sourceFixture.otherHex}`,
          {
            headers: { authorization: `Bearer ${tokenResult.token}` },
          },
        ),
      );
      expect(unauthorizedBlobRes.status).toBe(403);

      // Mock local Ollama API on target node
      const uploadedDigests: Array<string> = [];
      let createdModel: string | null = null;
      const targetOllamaFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes("/api/blobs/") && init?.method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        if (url.includes("/api/blobs/") && init?.method === "POST") {
          uploadedDigests.push(decodeURIComponent(url.split("/api/blobs/")[1]!));
          return new Response(null, { status: 201 });
        }
        if (url.endsWith("/api/create") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { model: string };
          createdModel = body.model;
          return new Response(JSON.stringify({ status: "success" }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      };

      const targetSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: targetModelsDir,
        ollamaBaseUrl: "http://127.0.0.1:11434",
        loopbackFetch: targetOllamaFetch,
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        stagingParentDir: NodePath.join(sourceFixture.root, "staging"),
      }).pipe(Effect.provide(mockEnvLayer(targetEnvId, "Target Linux")));

      const initial = yield* targetSync.pullFromPeer({
        sourceBaseUrl: `http://studio.local:${peerServer.port}`,
        tag: "qwen3:8b",
        transferToken: tokenResult.token,
      });
      expect(initial.status).toBe("queued");

      const finalState = yield* waitForPullCompletion(targetSync, "qwen3:8b");
      expect(finalState.error).toBeUndefined();
      expect(finalState.status).toBe("completed");
      expect(finalState.bytesTransferred).toBeGreaterThan(0);
      expect(uploadedDigests).toEqual([
        `sha256:${sourceFixture.configHex}`,
        `sha256:${sourceFixture.layerHex}`,
      ]);
      expect(createdModel).toBe("qwen3:8b");
    }).pipe(Effect.scoped),
);

it.live(
  "falls back to validated OLLAMA_MODELS import when local Ollama HTTP API is unavailable and supports cancelPull",
  () =>
    Effect.gen(function* () {
      const sourceFixture = yield* Effect.acquireRelease(
        Effect.promise(() => createTempOllamaModelsFixture()),
        (f) => Effect.promise(() => f.cleanup()),
      );
      const targetModelsDir = NodePath.join(sourceFixture.root, "target-fallback-models");
      const sourceSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: sourceFixture.modelsDir,
        secret: new Uint8Array(32).fill(31),
      }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")));
      const tokenResult = yield* sourceSync.issueLanSyncToken("qwen3:8b");
      const manifest = yield* sourceSync.inspectLocalManifest("qwen3:8b");

      const fallbackSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: targetModelsDir,
        ollamaBaseUrl: "http://127.0.0.1:19998",
        loopbackFetch: async () => {
          throw new Error("connection refused");
        },
        stagingParentDir: NodePath.join(sourceFixture.root, "staging-fallback"),
        pinnedFetch: async (req) => {
          if (req.pathWithQuery.startsWith(LanModelSync.LAN_SYNC_MANIFEST_PATH)) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(JSON.stringify(manifest)));
                  controller.close();
                },
              }),
            };
          }
          const blobId = decodeURIComponent(req.pathWithQuery.split("/").pop()!);
          const bytes = await NodeFSP.readFile(NodePath.join(sourceFixture.blobsDir, blobId));
          return {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(bytes));
                controller.close();
              },
            }),
          };
        },
      }).pipe(Effect.provide(mockEnvLayer(targetEnvId, "Target Linux")));

      yield* fallbackSync.pullFromPeer({
        sourceBaseUrl: "http://192.168.1.44:3773",
        tag: "qwen3:8b",
        transferToken: tokenResult.token,
      });
      const completed = yield* waitForPullCompletion(fallbackSync, "qwen3:8b");
      expect(completed.status).toBe("completed");

      const importedLayer = yield* Effect.promise(() =>
        NodeFSP.readFile(
          NodePath.join(targetModelsDir, "blobs", `sha256-${sourceFixture.layerHex}`),
        ),
      );
      expect(importedLayer.equals(sourceFixture.layerBytes)).toBe(true);

      // Test cancelPull on an in-flight pull
      const slowSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: targetModelsDir,
        pinnedFetch: (_req) =>
          new Promise((_resolve, reject) => {
            _req.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      }).pipe(Effect.provide(mockEnvLayer(targetEnvId, "Target Linux")));

      yield* slowSync.pullFromPeer({
        sourceBaseUrl: "http://192.168.1.45:3773",
        tag: "qwen3:8b",
        transferToken: tokenResult.token,
      });
      const cancelled = yield* slowSync.cancelPull("qwen3:8b");
      expect(cancelled).toBe(true);
      const statusAfterCancel = yield* slowSync.getPeerPullStatus({ tag: "qwen3:8b" });
      expect(statusAfterCancel.pulls[0]?.status).toBe("failed");
      expect(statusAfterCancel.pulls[0]?.error).toContain("cancelled");
    }).pipe(Effect.scoped),
);

it.live("fails pull when peer serves corrupted blob failing SHA-256 verification", () =>
  Effect.gen(function* () {
    const sourceFixture = yield* Effect.acquireRelease(
      Effect.promise(() => createTempOllamaModelsFixture()),
      (f) => Effect.promise(() => f.cleanup()),
    );

    const sourceSync = yield* LanModelSync.makeWith({
      ollamaModelsDir: sourceFixture.modelsDir,
      secret: new Uint8Array(32).fill(15),
    }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")));
    const tokenResult = yield* sourceSync.issueLanSyncToken("qwen3:8b");
    const manifest = yield* sourceSync.inspectLocalManifest("qwen3:8b");

    const corruptSync = yield* LanModelSync.makeWith({
      ollamaModelsDir: NodePath.join(sourceFixture.root, "target-models"),
      ollamaBaseUrl: "http://127.0.0.1:19999",
      stagingParentDir: NodePath.join(sourceFixture.root, "staging"),
      pinnedFetch: async (req) => {
        if (req.pathWithQuery.startsWith(LanModelSync.LAN_SYNC_MANIFEST_PATH)) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(JSON.stringify(manifest)));
                controller.close();
              },
            }),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("CORRUPTED-BYTES"));
              controller.close();
            },
          }),
        };
      },
    }).pipe(Effect.provide(mockEnvLayer(targetEnvId, "Target Linux")));

    yield* corruptSync.pullFromPeer({
      sourceBaseUrl: "http://192.168.1.40:3773",
      tag: "qwen3:8b",
      transferToken: tokenResult.token,
    });

    const finalState = yield* waitForPullCompletion(corruptSync, "qwen3:8b");
    expect(finalState.status).toBe("failed");
    expect(finalState.error).toContain("SHA-256 verification failed");
  }).pipe(Effect.scoped),
);

it.live("rejects HTTP 3xx redirects during pinned LAN sync fetch", () =>
  Effect.gen(function* () {
    const redirectServer = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
            const server = NodeHttp.createServer((_req, res) => {
              res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
            });
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address();
              if (!addr || typeof addr === "string") throw new Error("no port");
              resolve({
                port: addr.port,
                close: () => {
                  server.closeAllConnections();
                  server.close();
                },
              });
            });
          }),
      ),
      (srv) => Effect.sync(srv.close),
    );

    const sync = yield* LanModelSync.makeWith({
      ollamaBaseUrl: "http://127.0.0.1:19999",
    }).pipe(Effect.provide(mockEnvLayer(targetEnvId, "Target Linux")));

    yield* sync.pullFromPeer({
      sourceBaseUrl: `http://127.0.0.1:${redirectServer.port}`,
      tag: "qwen3:8b",
      transferToken: "dummy.token",
    });

    const finalState = yield* waitForPullCompletion(sync, "qwen3:8b");
    expect(finalState.status).toBe("failed");
    expect(finalState.error).toContain("redirect");
  }).pipe(Effect.scoped),
);

it.effect("verifies handleManifestRequest and handleBlobRequest HttpRouter handlers directly", () =>
  Effect.gen(function* () {
    const fixture = yield* Effect.acquireRelease(
      Effect.promise(() => createTempOllamaModelsFixture()),
      (f) => Effect.promise(() => f.cleanup()),
    );
    const sync = yield* LanModelSync.makeWith({
      ollamaModelsDir: fixture.modelsDir,
      secret: new Uint8Array(32).fill(21),
    }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")));

    const tokenResult = yield* sync.issueLanSyncToken("qwen3:8b");

    // Exercise handleManifestRequest with missing auth -> 401
    const unauthReq = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:3773${LanModelSync.LAN_SYNC_MANIFEST_PATH}?tag=qwen3:8b`),
    );
    const unauthRes = yield* sync.handleManifestRequest(unauthReq);
    expect(unauthRes.status).toBe(401);

    // Exercise handleManifestRequest with valid auth -> 200
    const authReq = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:3773${LanModelSync.LAN_SYNC_MANIFEST_PATH}?tag=qwen3:8b`, {
        headers: { authorization: `Bearer ${tokenResult.token}` },
      }),
    );
    const authRes = yield* sync.handleManifestRequest(authReq);
    expect(authRes.status).toBe(200);

    // Exercise handleBlobRequest with invalid digest -> 400
    const badBlobReq = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:3773${LanModelSync.LAN_SYNC_BLOB_PATH_PREFIX}/not-a-digest`, {
        headers: { authorization: `Bearer ${tokenResult.token}` },
      }),
    );
    const badBlobRes = yield* sync.handleBlobRequest(badBlobReq, "not-a-digest");
    expect(badBlobRes.status).toBe(400);

    // Exercise handleBlobRequest with valid digest belonging to tag -> 200
    const validBlobId = `sha256-${fixture.layerHex}`;
    const goodBlobReq = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:3773${LanModelSync.LAN_SYNC_BLOB_PATH_PREFIX}/${validBlobId}`, {
        headers: { authorization: `Bearer ${tokenResult.token}` },
      }),
    );
    const goodBlobRes = yield* sync.handleBlobRequest(goodBlobReq, validBlobId);
    expect(goodBlobRes.status).toBe(200);
  }).pipe(Effect.scoped),
);

it.effect(
  "rejects cross-environment HMAC tokens, malformed token formats, decimal metadata IPs, 0.0.0.0, fe80::1, and symlinked manifest directories",
  () =>
    Effect.gen(function* () {
      const sharedSecret = new Uint8Array(32).fill(42);
      const sourceSync = yield* LanModelSync.makeWith({ secret: sharedSecret }).pipe(
        Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")),
      );
      const otherNodeSync = yield* LanModelSync.makeWith({ secret: sharedSecret }).pipe(
        Effect.provide(mockEnvLayer(targetEnvId, "Other Node")),
      );

      // Token minted by sourceEnvId even with identical secret is rejected by targetEnvId
      const sourceIssued = yield* sourceSync.issueLanSyncToken("qwen3:8b");
      expect(yield* otherNodeSync.verifyLanSyncToken(sourceIssued.token, "qwen3:8b")).toBeNull();

      // Malformed/non-canonical token shapes rejected
      for (const badToken of [
        "",
        "onlyonepart",
        ".sig",
        "payload.",
        "a.b.c",
        `${sourceIssued.token}=`,
      ]) {
        expect(yield* sourceSync.verifyLanSyncToken(badToken, "qwen3:8b")).toBeNull();
      }

      // Disallowed SSRF targets: decimal 169.254.169.254, 0.0.0.0, IPv6 link-local fe80::1
      for (const badUrl of [
        "http://2852039166:3773",
        "http://0.0.0.0:3773",
        "http://[fe80::1]:3773",
      ]) {
        const res = yield* Effect.promise(() => LanModelSync.resolveAndPinPrivatePeer(badUrl));
        expect(res.ok).toBe(false);
      }

      // Symlinked manifests directory inside OLLAMA_MODELS must be rejected
      const fixture = yield* Effect.acquireRelease(
        Effect.promise(() => createTempOllamaModelsFixture()),
        (f) => Effect.promise(() => f.cleanup()),
      );
      const outsideManifests = NodePath.join(fixture.root, "outside-manifests");
      yield* Effect.promise(async () => {
        await NodeFSP.rename(NodePath.join(fixture.modelsDir, "manifests"), outsideManifests);
        await NodeFSP.symlink(outsideManifests, NodePath.join(fixture.modelsDir, "manifests"));
      });
      const symlinkedSync = yield* LanModelSync.makeWith({
        ollamaModelsDir: fixture.modelsDir,
        secret: sharedSecret,
      }).pipe(Effect.provide(mockEnvLayer(sourceEnvId, "Source Mac")));
      const err = yield* symlinkedSync.inspectLocalManifest("qwen3:8b").pipe(Effect.flip);
      expect(err.code).toBe("manifest_not_found");
    }).pipe(Effect.scoped),
);
