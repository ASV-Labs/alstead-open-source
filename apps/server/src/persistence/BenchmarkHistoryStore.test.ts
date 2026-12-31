import { expect, it } from "@effect/vitest";
import { InferenceServerId, type BenchmarkRunState } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BenchmarkHistoryStore from "./BenchmarkHistoryStore.ts";
import * as Sqlite from "./Sqlite.ts";

const ollamaId = InferenceServerId.make("ollama");
const layer = BenchmarkHistoryStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const sampleRun = (overrides: Partial<BenchmarkRunState> = {}): BenchmarkRunState => ({
  runId: "bench-run-1",
  computerId: "mac-studio-m4",
  computerLabel: "Charles Mac Studio",
  status: "stopped",
  startedAt: "2026-12-30T10:00:00.000Z",
  updatedAt: "2026-12-30T10:01:00.000Z",
  completedAt: null,
  categories: ["speed", "coding", "tools", "long_doc", "everyday", "vision"],
  totalModels: 2,
  completedModels: 1,
  entries: [
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      modelId: "qwen4:35b-a3b",
      engine: "Ollama",
      sizeBytes: 23_000_000_000,
      quantization: "Q4_K_M",
      status: "ok",
      ttftMs: 180,
      tokensPerSecond: 78.4,
      totalMs: 1200,
      outputTokens: 64,
      recommendedLane: "code",
      unloadedAfterRun: true,
      overallScore: 89,
      categoryResults: [
        {
          category: "speed",
          status: "ok",
          score: 92,
          durationMs: 420,
          tokensPerSecond: 78.4,
          ttftMs: 180,
          detail: "78.4 tok/s, 180 ms TTFT",
        },
        {
          category: "coding",
          status: "ok",
          score: 100,
          durationMs: 500,
          tokensPerSecond: 75,
          ttftMs: 190,
          detail: "Passed 3/3 hidden unit tests in isolated child process",
        },
      ],
    },
  ],
  recommendedLaneModels: {
    code: { serverId: ollamaId, modelId: "qwen4:35b-a3b" },
  },
  ...overrides,
});

it.effect("persists, updates on stop/resume, and queries benchmark runs per computer", () =>
  Effect.gen(function* () {
    const store = yield* BenchmarkHistoryStore.BenchmarkHistoryStore;

    const initial = sampleRun();
    yield* store.saveRun(initial);
    yield* store.saveRun(
      sampleRun({
        runId: "bench-run-other",
        computerId: "linux-rtx",
        computerLabel: "Linux RTX 4090",
        status: "completed",
        updatedAt: "2026-12-30T09:00:00.000Z",
        completedAt: "2026-12-30T09:05:00.000Z",
      }),
    );

    const loaded = yield* store.getRun("bench-run-1");
    expect(loaded).toEqual(initial);
    expect(loaded?.entries[0]?.quantization).toBe("Q4_K_M");
    expect(loaded?.entries[0]?.categoryResults).toHaveLength(2);

    // Resume and update status to completed
    const resumed: BenchmarkRunState = {
      ...initial,
      status: "completed",
      completedModels: 2,
      updatedAt: "2026-12-30T10:03:00.000Z",
      completedAt: "2026-12-30T10:03:00.000Z",
    };
    yield* store.saveRun(resumed);

    const updated = yield* store.getRun("bench-run-1");
    expect(updated?.status).toBe("completed");
    expect(updated?.completedModels).toBe(2);

    const macRuns = yield* store.listByComputer({ computerId: "mac-studio-m4" });
    expect(macRuns).toHaveLength(1);
    expect(macRuns[0]?.runId).toBe("bench-run-1");

    const allRuns = yield* store.listByComputer({ limit: 10 });
    expect(allRuns.map((r) => r.runId)).toEqual(["bench-run-1", "bench-run-other"]);

    const missing = yield* store.getRun("nonexistent");
    expect(missing).toBeNull();
  }).pipe(Effect.provide(layer)),
);
