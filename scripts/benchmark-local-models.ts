#!/usr/bin/env node
// @effect-diagnostics globalFetch:off - Standalone local loopback benchmark CLI outside Effect runtime.
// @effect-diagnostics globalConsole:off - Standalone CLI stdout reporter.
// @effect-diagnostics globalDate:off - Standalone CLI timestamp.
/**
 * benchmark-local-models.ts — Reproducible $0 local model benchmark & JEV lane recommender.
 *
 * Strictly loopback-only (`127.0.0.1` / `localhost` / `::1`) so it NEVER triggers paid cloud APIs.
 * Benchmarks each installed Ollama model sequentially (1 model resident at a time), measures real
 * cold-load + TTFT + decode `tok/s` with `reasoning_effort: "none"`, recommends Quick/Code/Deep/Vision
 * JEV lanes, and immediately unloads each model (`keep_alive: 0`) so host RAM / VRAM returns to 0 GB.
 *
 * Usage:
 *   mise exec node@24.13.1 -- node scripts/benchmark-local-models.ts [--base-url http://127.0.0.1:11434] [--max-tokens 64] [--json]
 */

import * as NodeOS from "node:os";

import { assertStrictLoopbackUrl } from "@alstead/shared/loopbackUrl";

interface OllamaTagModel {
  readonly name: string;
  readonly size?: number;
  readonly details?: {
    readonly quantization_level?: string;
    readonly parameter_size?: string;
  };
}

interface BenchmarkRow {
  readonly modelId: string;
  readonly sizeGb: number | null;
  readonly quant: string | null;
  readonly status: "ok" | "error";
  readonly ttftMs: number | null;
  readonly decodeTokPerSec: number | null;
  readonly totalMs: number;
  readonly outputTokens: number;
  readonly recommendedLane: "quick" | "code" | "deep" | "vision" | null;
  readonly unloaded: boolean;
  readonly error?: string;
}

const GIB = 1024 ** 3;

function classifyRecommendedLane(
  modelId: string,
  sizeBytes?: number,
): "quick" | "code" | "deep" | "vision" {
  const lower = modelId.toLowerCase();
  if (/(^|[^a-z])(vl|vision|llava|pixtral|gemma4|gemma3)([^a-z]|$)/i.test(lower)) {
    return "vision";
  }
  if (/(coder|codestral|devstral|starcoder|qwen.*code)/i.test(lower)) {
    return "code";
  }
  if (sizeBytes !== undefined && sizeBytes > 0 && sizeBytes <= 8 * GIB) {
    return "quick";
  }
  if (/(^|[^a-z0-9])(quick|mini|nano|tiny|flash|fast|[1-9]b)([^a-z0-9]|$)/i.test(lower)) {
    return "quick";
  }
  return "deep";
}

async function unloadOllama(origin: string, modelId: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId, keep_alive: 0 }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function benchmarkSingleModel(
  origin: string,
  model: OllamaTagModel,
  maxTokens: number,
): Promise<BenchmarkRow> {
  const sizeGb =
    typeof model.size === "number" && model.size > 0 ? Number((model.size / GIB).toFixed(1)) : null;
  const quant = model.details?.quantization_level ?? null;
  const startedAt = performance.now();
  let ttftMs: number | null = null;
  let firstTokenAt: number | null = null;
  let outputTokens = 0;
  let nativeTokPerSec: number | null = null;
  let status: "ok" | "error" = "error";
  let errorMsg: string | undefined;

  try {
    const res = await fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({
        model: model.name,
        temperature: 0,
        max_tokens: maxTokens,
        reasoning_effort: "none",
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          {
            role: "system",
            content: "Answer concisely in 2 short sentences of TypeScript engineering advice.",
          },
          {
            role: "user",
            content: "Why should file writes validate canonical realpaths before writing?",
          },
        ],
      }),
    });

    if (!res.ok || !res.body) {
      errorMsg = `HTTP ${res.status}`;
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let contentChunks = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "" || payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{
                delta?: {
                  content?: string;
                  reasoning?: string;
                  reasoning_content?: string;
                };
              }>;
              usage?: { completion_tokens?: number };
              timings?: { predicted_n?: number; predicted_per_second?: number };
            };
            const choiceDelta = parsed.choices?.[0]?.delta;
            const delta =
              typeof choiceDelta?.content === "string" && choiceDelta.content.length > 0
                ? choiceDelta.content
                : typeof choiceDelta?.reasoning === "string" && choiceDelta.reasoning.length > 0
                  ? choiceDelta.reasoning
                  : typeof choiceDelta?.reasoning_content === "string" &&
                      choiceDelta.reasoning_content.length > 0
                    ? choiceDelta.reasoning_content
                    : undefined;
            if (delta !== undefined) {
              if (firstTokenAt === null) {
                firstTokenAt = performance.now();
                ttftMs = Math.round(firstTokenAt - startedAt);
              }
              contentChunks += 1;
            }
            if (
              typeof parsed.timings?.predicted_per_second === "number" &&
              Number.isFinite(parsed.timings.predicted_per_second) &&
              parsed.timings.predicted_per_second > 0
            ) {
              nativeTokPerSec = Number(parsed.timings.predicted_per_second.toFixed(1));
            }
            if (
              typeof parsed.timings?.predicted_n === "number" &&
              parsed.timings.predicted_n > outputTokens
            ) {
              outputTokens = parsed.timings.predicted_n;
            }
            if (
              typeof parsed.usage?.completion_tokens === "number" &&
              parsed.usage.completion_tokens > outputTokens
            ) {
              outputTokens = parsed.usage.completion_tokens;
            }
          } catch {
            // Ignore partial/non-JSON SSE frames
          }
        }
      }

      if (outputTokens === 0) outputTokens = contentChunks;
      status = outputTokens > 0 ? "ok" : "error";
      if (status === "error") errorMsg = "No completion tokens received";
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    // Always unload immediately so Unified RAM / VRAM stays clean between models
  }

  const finishedAt = performance.now();
  const totalMs = Math.round(finishedAt - startedAt);
  const decodeSeconds =
    firstTokenAt !== null && finishedAt > firstTokenAt
      ? (finishedAt - firstTokenAt) / 1000
      : totalMs / 1000;
  const decodeTokens = firstTokenAt !== null ? Math.max(1, outputTokens - 1) : outputTokens;
  const decodeTokPerSec =
    status !== "ok"
      ? null
      : nativeTokPerSec !== null
        ? nativeTokPerSec
        : decodeTokens > 0 && decodeSeconds > 0
          ? Number((decodeTokens / decodeSeconds).toFixed(1))
          : null;

  const unloaded = await unloadOllama(origin, model.name);

  return {
    modelId: model.name,
    sizeGb,
    quant,
    status,
    ttftMs,
    decodeTokPerSec,
    totalMs,
    outputTokens,
    recommendedLane: status === "ok" ? classifyRecommendedLane(model.name, model.size) : null,
    unloaded,
    ...(errorMsg !== undefined ? { error: errorMsg } : {}),
  };
}

function printUsage() {
  console.log(`benchmark-local-models.ts — Reproducible $0 local model benchmark & JEV lane recommender

Strictly loopback-only (127.0.0.1 / localhost / ::1) so it never calls paid cloud APIs.
Benchmarks installed Ollama models sequentially (1 resident at a time), measures TTFT +
decode tok/s, recommends Quick/Code/Deep/Vision JEV lanes, and unloads each model (keep_alive: 0).

Usage:
  node scripts/benchmark-local-models.ts [options]

Options:
  --base-url <url>     Loopback Ollama base URL (default: http://127.0.0.1:11434)
  --max-tokens <n>     Max output tokens per model, clamped to 8..256 (default: 48)
  --json               Print structured JSON summary instead of line-by-line progress
  -h, --help           Show this usage message and exit 0`);
}

async function main() {
  const args = process.argv.slice(2);
  let baseUrl = "http://127.0.0.1:11434";
  let maxTokens = 48;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return;
    } else if (arg === "--base-url" && args[i + 1]) {
      baseUrl = args[++i]!;
    } else if (arg === "--max-tokens" && args[i + 1]) {
      maxTokens = Math.max(8, Math.min(256, Number(args[++i]) || 48));
    } else if (arg === "--json") {
      asJson = true;
    }
  }

  const origin = assertStrictLoopbackUrl(baseUrl).origin;
  const tagsRes = await fetch(`${origin}/api/tags`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!tagsRes.ok) {
    throw new Error(
      `Failed to list local Ollama models at ${origin}/api/tags (HTTP ${tagsRes.status})`,
    );
  }
  const tagsJson = (await tagsRes.json()) as { models?: OllamaTagModel[] };
  const models = [...(tagsJson.models ?? [])].toSorted((a, b) => (a.size ?? 0) - (b.size ?? 0));

  const rows: BenchmarkRow[] = [];
  for (const model of models) {
    const row = await benchmarkSingleModel(origin, model, maxTokens);
    rows.push(row);
    if (!asJson) {
      console.log(
        `[bench] ${row.modelId.padEnd(44)} | ${(row.sizeGb !== null ? `${row.sizeGb} GB` : "?").padStart(7)} | TTFT ${(row.ttftMs !== null ? `${row.ttftMs}ms` : "err").padStart(7)} | ${(row.decodeTokPerSec !== null ? `${row.decodeTokPerSec} tok/s` : "err").padStart(11)} | lane=${(row.recommendedLane ?? "-").padEnd(6)} | unloaded=${row.unloaded}`,
      );
    }
  }

  const psRes = await fetch(`${origin}/api/ps`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const psJson = (await psRes.json()) as { models?: unknown[] };

  const summary = {
    timestamp: new Date().toISOString(),
    host: {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI benchmark script outside Effect runtime
      platform: NodeOS.platform(),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI benchmark script outside Effect runtime
      arch: NodeOS.arch(),
      totalMemoryGb: Number((NodeOS.totalmem() / GIB).toFixed(1)),
      cpuModel: NodeOS.cpus()[0]?.model ?? "unknown",
    },
    endpoint: origin,
    costUsd: 0,
    maxTokens,
    rows,
    postRunResidentModels: psJson.models?.length ?? 0,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `\nDone: ${rows.filter((r) => r.status === "ok").length}/${rows.length} models benchmarked at $0 local; resident models after cleanup: ${summary.postRunResidentModels}`,
    );
  }
}

await main();
