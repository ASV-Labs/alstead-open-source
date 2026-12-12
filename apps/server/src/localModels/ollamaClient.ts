// @effect-diagnostics globalFetch:off globalDate:off globalDateInEffect:off globalTimers:off - plain async client for the local Ollama HTTP API (streamed pulls, long model loads); LocalModels wraps it at the service boundary.
import type { LocalModelCheckResult, LocalModelPullState } from "@t3tools/contracts";

export const OLLAMA_TAG =
  /^[a-z0-9][a-z0-9._-]{0,80}(\/[a-z0-9][a-z0-9._-]{0,80})?(:[a-z0-9][a-z0-9._-]{0,60})?$/;

export function ollamaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim();
  if (!raw) return "http://127.0.0.1:11434";
  const withScheme = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    if (!url.port) url.port = "11434";
    return url.origin;
  } catch {
    return "http://127.0.0.1:11434";
  }
}

export async function getJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

type OllamaChatMessage = {
  role: string;
  content: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
};
type OllamaChatResponse = {
  message?: OllamaChatMessage;
  eval_count?: number;
  eval_duration?: number;
  error?: string;
};

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get today's weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    },
  },
};

/** The model check: one tool call with the right argument, then an answer that uses the result. */
export async function runModelCheck(
  base: string,
  tag: string,
  now: () => number = Date.now,
): Promise<LocalModelCheckResult> {
  const steps: { label: string; ok: boolean; detail: string }[] = [];
  const done = (tokensPerSecond: number | null): LocalModelCheckResult => ({
    tag,
    passed: steps.length > 0 && steps.every((step) => step.ok),
    tokensPerSecond,
    steps,
    checkedAt: now(),
  });
  const tags = await getJson<{ models?: { name: string }[] }>(`${base}/api/tags`, 3000);
  if (!tags) {
    steps.push({
      label: "Ollama is running",
      ok: false,
      detail: "Ollama didn't answer on this computer.",
    });
    return done(null);
  }
  const names = new Set((tags.models ?? []).map((m) => m.name));
  const installed = names.has(tag) || names.has(`${tag}:latest`);
  steps.push({
    label: "Model is installed",
    ok: installed,
    detail: installed ? tag : `${tag} isn't installed yet.`,
  });
  if (!installed) return done(null);

  const chat = async (messages: OllamaChatMessage[]) => {
    try {
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The first call may load the model into memory, which can take a while.
        signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({ model: tag, messages, tools: [WEATHER_TOOL], stream: false }),
      });
      return (await response.json()) as OllamaChatResponse;
    } catch (error) {
      return { error: error instanceof Error ? error.message : "request failed" };
    }
  };

  const question: OllamaChatMessage[] = [
    { role: "system", content: "You can call tools. Use them when they help." },
    { role: "user", content: "What's the weather in Olympia today? Use the get_weather tool." },
  ];
  const first = await chat(question);
  const call = first.message?.tool_calls?.[0];
  const city =
    typeof call?.function.arguments?.city === "string" ? call.function.arguments.city : "";
  const calledRight = call?.function.name === "get_weather" && /olympia/i.test(city);
  steps.push({
    label: "Calls a tool when asked",
    ok: calledRight,
    detail: first.error
      ? first.error
      : call
        ? `Called ${call.function.name}(${JSON.stringify(call.function.arguments)})`
        : "Answered in text instead of calling the tool.",
  });
  if (!calledRight || !first.message) return done(null);

  const second = await chat([
    ...question,
    first.message,
    {
      role: "tool",
      content: JSON.stringify({ city: "Olympia", forecast: "light rain", temperature_f: 47 }),
    },
  ]);
  const answer = second.message?.content ?? "";
  const usedResult = /47/.test(answer) || /rain/i.test(answer);
  steps.push({
    label: "Uses the tool's result in its answer",
    ok: usedResult,
    detail: second.error ?? (answer.trim().slice(0, 160) || "Empty answer."),
  });
  const tokensPerSecond =
    second.eval_count && second.eval_duration
      ? Math.round((second.eval_count / (second.eval_duration / 1e9)) * 10) / 10
      : null;
  return done(tokensPerSecond);
}

export type PullSink = (patch: Partial<LocalModelPullState>) => void;

/** Streams Ollama's pull progress for one tag into `setPull`. */
/** A download that sends nothing for this long is treated as stuck and stopped. */
export const PULL_STALL_MS = 120_000;

export async function runPull(
  base: string,
  tag: string,
  setPull: PullSink,
  stallMs: number = PULL_STALL_MS,
): Promise<void> {
  const layers = new Map<string, { total: number; completed: number }>();
  let succeeded = false;
  const abort = new AbortController();
  let stalled = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      abort.abort();
    }, stallMs);
  };
  try {
    armStall();
    const response = await fetch(`${base}/api/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: tag, stream: true }),
      signal: abort.signal,
    });
    if (!response.ok || !response.body) {
      setPull({ status: "failed", message: `Ollama answered ${response.status}.` });
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      armStall();
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as {
          status?: string;
          digest?: string;
          total?: number;
          completed?: number;
          error?: string;
        };
        if (event.error) {
          setPull({ status: "failed", message: event.error });
          return;
        }
        if (event.digest && event.total) {
          layers.set(event.digest, { total: event.total, completed: event.completed ?? 0 });
        }
        let total = 0;
        let completed = 0;
        for (const layer of layers.values()) {
          total += layer.total;
          completed += layer.completed;
        }
        if (event.status === "success") succeeded = true;
        setPull({
          status: event.status === "success" ? "done" : "pulling",
          totalBytes: total,
          completedBytes: event.status === "success" ? total : completed,
          message: event.status ?? null,
        });
      }
    }
    if (!succeeded) {
      setPull({ status: "failed", message: "Ollama stopped before the download finished." });
    }
  } catch (error) {
    setPull({
      status: "failed",
      message: stalled
        ? "Ollama stopped sending the download. Check Ollama and try again."
        : error instanceof Error
          ? error.message
          : "Download failed.",
    });
  } finally {
    clearTimeout(stallTimer);
  }
}

/** Wall-clock time for pull progress, which is updated from plain async code. */
export const nowMs = (): number => Date.now();
