// @effect-diagnostics globalFetch:off globalDate:off globalDateInEffect:off globalTimers:off - plain async client for the local Ollama HTTP API (streamed pulls, long model loads); LocalModels wraps it at the service boundary.
import type { LocalModelCheckResult, LocalModelPullState } from "@alstead/contracts";

import { isStrictLoopbackUrl } from "../inference/loopbackUrl.ts";

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const MAX_OLLAMA_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_PULL_LINE_BYTES = 256 * 1024;
export const MAX_PULL_LAYERS = 256;

export const OLLAMA_TAG =
  /^(?!.{161})(?!.*\.\.)(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/){0,4}[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,60})?$/;

/**
 * Resolves `OLLAMA_HOST` strictly to a credential-free loopback origin (`127.0.0.1`, `[::1]`),
 * pinning `localhost` / `0.0.0.0` / `::` to `127.0.0.1`. Rejects remote hosts, embedded
 * credentials, query strings, and non-HTTP schemes by falling back safely to `http://127.0.0.1:11434`.
 */
export function ollamaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim();
  if (!raw) return DEFAULT_OLLAMA_BASE_URL;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      return DEFAULT_OLLAMA_BASE_URL;
    }
    if (
      url.hostname === "0.0.0.0" ||
      url.hostname === "[::]" ||
      url.hostname === "::" ||
      url.hostname.toLowerCase() === "localhost"
    ) {
      url.hostname = "127.0.0.1";
    }
    if (!url.port) url.port = "11434";
    const candidate = url.origin;
    return isStrictLoopbackUrl(candidate) ? candidate : DEFAULT_OLLAMA_BASE_URL;
  } catch {
    return DEFAULT_OLLAMA_BASE_URL;
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ readonly text: string; readonly exceeded: boolean }> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { text: "", exceeded: true };
    }
    return { text, exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (exceeded) return { text: "", exceeded: true };
  return { text: Buffer.concat(chunks, totalBytes).toString("utf8"), exceeded: false };
}

export async function getJson<T>(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!isStrictLoopbackUrl(url) || signal?.aborted) return null;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: combined,
    });
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const { text, exceeded } = await readBoundedText(response, MAX_OLLAMA_JSON_BYTES);
    if (exceeded) return null;
    return JSON.parse(text) as T;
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
  signal?: AbortSignal,
): Promise<LocalModelCheckResult> {
  const steps: { label: string; ok: boolean; detail: string }[] = [];
  const done = (tokensPerSecond: number | null): LocalModelCheckResult => ({
    tag,
    passed: steps.length > 0 && steps.every((step) => step.ok),
    tokensPerSecond,
    steps,
    checkedAt: now(),
  });
  if (!isStrictLoopbackUrl(base)) {
    steps.push({
      label: "Loopback Ollama check",
      ok: false,
      detail: "Refused non-loopback Ollama address.",
    });
    return done(null);
  }
  const tags = await getJson<{ models?: { name: string }[] }>(`${base}/api/tags`, 3000, signal);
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
      const timeoutSignal = AbortSignal.timeout(180_000);
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        // The first call may load the model into memory, which can take a while.
        signal: combined,
        body: JSON.stringify({ model: tag, messages, tools: [WEATHER_TOOL], stream: false }),
      });
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        return { error: `Refused HTTP ${response.status} redirect from Ollama.` };
      }
      if (!response.ok) {
        const { text } = await readBoundedText(response, 64 * 1024);
        try {
          const parsedErr = JSON.parse(text) as { readonly error?: unknown };
          if (typeof parsedErr.error === "string" && parsedErr.error.trim() !== "") {
            return { error: `Ollama returned HTTP ${response.status}: ${parsedErr.error.trim()}` };
          }
        } catch {
          // Non-JSON error body; fall through to concise HTTP status message.
        }
        return { error: `Ollama returned HTTP ${response.status}.` };
      }
      const { text, exceeded } = await readBoundedText(response, MAX_OLLAMA_JSON_BYTES);
      if (exceeded) {
        return { error: "Ollama response exceeded size limit." };
      }
      return JSON.parse(text) as OllamaChatResponse;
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
  signal?: AbortSignal,
): Promise<void> {
  if (!isStrictLoopbackUrl(base)) {
    setPull({ status: "failed", message: "Refused non-loopback Ollama address." });
    return;
  }
  if (signal?.aborted) {
    setPull({ status: "failed", message: "Download cancelled." });
    return;
  }

  const layers = new Map<string, { total: number; completed: number }>();
  let succeeded = false;
  const abort = new AbortController();
  let stalled = false;
  let cancelledByCaller = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const onCallerAbort = () => {
    cancelledByCaller = true;
    abort.abort(signal?.reason);
  };
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      abort.abort();
    }, stallMs);
  };

  const processNdjsonLine = (line: string): "continue" | "stop" => {
    const trimmed = line.trim();
    if (!trimmed) return "continue";
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore malformed NDJSON fragments so a single bad line never crashes the pull stream.
      return "continue";
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return "continue";
    }
    const event = parsed as {
      status?: unknown;
      digest?: unknown;
      total?: unknown;
      completed?: unknown;
      error?: unknown;
    };
    if (typeof event.error === "string" && event.error.trim() !== "") {
      setPull({ status: "failed", message: event.error });
      return "stop";
    }
    if (
      typeof event.digest === "string" &&
      event.digest !== "" &&
      typeof event.total === "number" &&
      Number.isFinite(event.total) &&
      event.total > 0
    ) {
      const completed =
        typeof event.completed === "number" &&
        Number.isFinite(event.completed) &&
        event.completed >= 0
          ? event.completed
          : 0;
      if (layers.has(event.digest) || layers.size < MAX_PULL_LAYERS) {
        layers.set(event.digest, { total: event.total, completed });
      }
    }
    let total = 0;
    let completed = 0;
    for (const layer of layers.values()) {
      total += layer.total;
      completed += layer.completed;
    }
    const statusText = typeof event.status === "string" ? event.status : null;
    if (statusText === "success") succeeded = true;
    setPull({
      status: statusText === "success" ? "done" : "pulling",
      totalBytes: total,
      completedBytes: statusText === "success" ? total : completed,
      message: statusText,
    });
    return "continue";
  };

  try {
    armStall();
    const response = await fetch(`${base}/api/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: tag, stream: true }),
      redirect: "error",
      signal: abort.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      setPull({
        status: "failed",
        message: `Refused HTTP ${response.status} redirect from Ollama.`,
      });
      return;
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      setPull({ status: "failed", message: `Ollama answered ${response.status}.` });
      return;
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      armStall();
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      if (Buffer.byteLength(buffered, "utf8") > MAX_PULL_LINE_BYTES) {
        setPull({ status: "failed", message: "Ollama pull stream sent an oversized line." });
        return;
      }
      for (const line of lines) {
        if (Buffer.byteLength(line, "utf8") > MAX_PULL_LINE_BYTES) {
          setPull({ status: "failed", message: "Ollama pull stream sent an oversized line." });
          return;
        }
        if (processNdjsonLine(line) === "stop") return;
      }
    }
    buffered += decoder.decode();
    if (buffered.trim() !== "") {
      if (processNdjsonLine(buffered) === "stop") return;
    }
    if (!succeeded) {
      setPull({ status: "failed", message: "Ollama stopped before the download finished." });
    }
  } catch (error) {
    setPull({
      status: "failed",
      message: cancelledByCaller
        ? "Download cancelled."
        : stalled
          ? "Ollama stopped sending the download. Check Ollama and try again."
          : error instanceof Error
            ? error.message
            : "Download failed.",
    });
  } finally {
    clearTimeout(stallTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    if (reader !== undefined) {
      await reader.cancel().catch(() => undefined);
    }
  }
}

/** Wall-clock time for pull progress, which is updated from plain async code. */
export const nowMs = (): number => Date.now();
