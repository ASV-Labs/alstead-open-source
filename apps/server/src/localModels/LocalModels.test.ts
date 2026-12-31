// @effect-diagnostics nodeBuiltinImport:off - Tests spin up loopback HTTP servers and temporary MLX/LM Studio directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as Settings from "../serverSettings.ts";
import * as LocalModels from "./LocalModels.ts";
import type { runPull } from "./ollamaClient.ts";

const servers: NodeHttp.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of tempDirs.splice(0)) {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

async function startStubServer(
  handler: (path: string, res: NodeHttp.ServerResponse) => void,
): Promise<string> {
  const srv = NodeHttp.createServer((req, res) => handler(req.url ?? "", res));
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(srv.address() as NodeNet.AddressInfo).port}`;
}

const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
  string: () => Effect.succeed(""),
} as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"]);

describe("LocalModels", () => {
  it.effect(
    "detects weights across Ollama, LM Studio, and local MLX caches while ignoring symlinks",
    () =>
      Effect.gen(function* () {
        const fakeHome = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-lm-test-")),
        );
        tempDirs.push(fakeHome);

        // Create a real MLX model directory and a symlinked MLX directory that MUST be ignored.
        const mlxHub = NodePath.join(fakeHome, ".cache", "huggingface", "hub");
        const mlxReal = NodePath.join(
          mlxHub,
          "models--mlx-community--Qwen3.5-9B-4bit",
          "snapshots",
          "main",
        );
        yield* Effect.promise(() => NodeFSP.mkdir(mlxReal, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(mlxReal, "weights.safetensors"), Buffer.alloc(1024)),
        );

        const outsideSecret = NodePath.join(fakeHome, "outside-secret");
        yield* Effect.promise(() => NodeFSP.mkdir(outsideSecret, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(outsideSecret, "secret.bin"), Buffer.alloc(2048)),
        );
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            outsideSecret,
            NodePath.join(mlxHub, "models--mlx-community--Symlinked-Trap"),
          ),
        );

        // Create an LM Studio disk weight directory
        const lmsModelDir = NodePath.join(
          fakeHome,
          ".lmstudio",
          "models",
          "lmstudio-community",
          "Gemma-4-12B-GGUF",
        );
        yield* Effect.promise(() => NodeFSP.mkdir(lmsModelDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(lmsModelDir, "model.gguf"), Buffer.alloc(512)),
        );

        const ollamaUrl = yield* Effect.promise(() =>
          startStubServer((path, res) => {
            res.setHeader("content-type", "application/json");
            if (path === "/api/version") return res.end(JSON.stringify({ version: "0.9.0" }));
            if (path === "/api/tags") {
              return res.end(
                JSON.stringify({
                  models: [{ name: "qwen4:35b-a3b", size: 23_000_000_000 }],
                }),
              );
            }
            res.statusCode = 404;
            res.end();
          }),
        );

        const lmStudioUrl = yield* Effect.promise(() =>
          startStubServer((path, res) => {
            res.setHeader("content-type", "application/json");
            if (path === "/v1/models") {
              return res.end(JSON.stringify({ data: [{ id: "qwen3-coder:30b" }] }));
            }
            res.statusCode = 404;
            res.end();
          }),
        );

        const scan = yield* Effect.gen(function* () {
          const svc = yield* LocalModels.LocalModels;
          return yield* svc.scan;
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.effect(
              LocalModels.LocalModels,
              LocalModels.makeWith({
                baseUrl: ollamaUrl,
                lmStudioBaseUrl: lmStudioUrl,
                homeDir: fakeHome,
              }),
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  spawnerLayer,
                  Settings.layerTest({ localModelsTrendingEnabled: true }),
                ),
              ),
            ),
          ),
        );

        expect(scan.ollama.status).toBe("running");
        expect(scan.ollama.installed).toEqual([
          { name: "qwen4:35b-a3b", sizeBytes: 23_000_000_000 },
        ]);

        expect(scan.lmStudio.status).toBe("running");
        expect(scan.lmStudio.installed).toEqual([
          { name: "lmstudio-community/Gemma-4-12B-GGUF", sizeBytes: 512 },
          { name: "qwen3-coder:30b", sizeBytes: 0 },
        ]);

        expect(scan.mlx?.status).toBe("running");
        expect(scan.mlx?.installed).toEqual([
          { name: "mlx-community/Qwen3.5-9B-4bit", sizeBytes: 1024 },
        ]);

        // Weight reuse marks Ollama, LM Studio, and MLX weights as installed in unified catalog
        expect(scan.models.find((m) => m.tag === "qwen4:35b-a3b")?.installed).toBe(true);
        expect(scan.models.find((m) => m.tag === "qwen3.5:9b")?.installed).toBe(true);
        expect(scan.models.find((m) => m.tag === "gemma4:12b")?.installed).toBe(true);

        // Exposes catalogKind, provenance, tierRecommendation, and estimatedTokPerSec
        const abliterated = scan.models.find((m) => m.catalogKind === "abliterated");
        expect(abliterated).toBeDefined();
        expect(abliterated?.provenance?.abliteratedBy).toBeTruthy();
        expect(scan.models.find((m) => m.tag === "qwen4:35b-a3b")?.tierRecommendation).toBe(
          "sweet_spot",
        );
      }),
  );

  it.effect(
    "allows custom/abliterated/registry tags in pull while rejecting unsafe tags and unconfirmed unverified tags",
    () =>
      Effect.gen(function* () {
        const pulledTags: string[] = [];
        const fakeRunPull: typeof runPull = async (_base, tag, setPull) => {
          pulledTags.push(tag);
          await Promise.resolve();
          setPull({ status: "done", completedBytes: 100, totalBytes: 100, message: "success" });
        };

        yield* Effect.gen(function* () {
          const svc = yield* LocalModels.LocalModels;

          // Rejects path traversal and URL schemes
          const traversal = yield* svc.pull("../etc/passwd");
          expect(traversal.status).toBe("failed");

          const scheme = yield* svc.pull("https://evil.com/model");
          expect(scheme.status).toBe("failed");

          // Rejects unconfirmed custom tag when caller sets confirmed: false
          const unconfirmed = yield* svc.pull("custom-org/custom-model:Q4_K_M", {
            confirmed: false,
          });
          expect(unconfirmed.status).toBe("failed");

          // Allows registry-qualified abliterated & explicit user-confirmed custom tags
          const ablit = yield* svc.pull("hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated:Q4_K_M");
          expect(ablit.status).toBe("pulling");

          yield* Effect.promise(() => Promise.resolve());

          const custom = yield* svc.pull("hf.co/Org/Model:Quant", { confirmed: true });
          expect(custom.status).toBe("pulling");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.effect(
              LocalModels.LocalModels,
              LocalModels.makeWith({ runPullImpl: fakeRunPull }),
            ).pipe(Layer.provide(spawnerLayer)),
          ),
        );

        expect(pulledTags).toEqual([
          "hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated:Q4_K_M",
          "hf.co/Org/Model:Quant",
        ]);
      }),
  );
});
