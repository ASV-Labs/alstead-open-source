/**
 * Streamed replies from an OpenAI-compatible model server. The runner asks for a stream so it can
 * time the first token itself, then rebuilds the reply a non-streamed request would have returned.
 */
type Json = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown) => typeof value === "string" && value !== "";

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;

/** Whether a stream event carries model output: text, reasoning, or part of a tool call. */
const carriesToken = (event: unknown): boolean => {
  if (!isRecord(event)) return false;
  if (typeof event.type === "string") {
    return event.type.endsWith(".delta") && nonEmpty(event.delta);
  }
  const choices = Array.isArray(event.choices) ? event.choices : [];
  return choices.some((choice) => {
    const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : {};
    return (
      nonEmpty(delta.content) ||
      REASONING_FIELDS.some((field) => nonEmpty(delta[field])) ||
      (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
    );
  });
};

/**
 * Collects a server-sent event stream as it arrives. `firstTokenMs` is the time from `startedMs`
 * to the first event with model output; chunks may split lines anywhere.
 */
export class EventStreamReader {
  readonly events: Array<unknown> = [];
  firstTokenMs: number | undefined;
  #buffer = "";
  readonly #startedMs: number;

  constructor(startedMs: number) {
    this.#startedMs = startedMs;
  }

  push(chunk: string, nowMs: number) {
    this.#buffer += chunk;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) this.#line(line, nowMs);
  }

  end(nowMs: number) {
    const rest = this.#buffer;
    this.#buffer = "";
    if (rest !== "") this.#line(rest, nowMs);
  }

  #line(line: string, nowMs: number) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice("data:".length).trim();
    if (data === "" || data === "[DONE]") return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    this.events.push(event);
    if (this.firstTokenMs === undefined && carriesToken(event)) {
      this.firstTokenMs = nowMs - this.#startedMs;
    }
  }
}

/** The stream's error, when the server sent one in place of a reply. */
export const streamError = (events: ReadonlyArray<unknown>): string | undefined => {
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (isRecord(event.error)) return String(event.error.message ?? JSON.stringify(event.error));
    if (event.type === "error") return String(event.message ?? JSON.stringify(event));
    if (event.type === "response.failed" && isRecord(event.response)) {
      const error = event.response.error;
      return isRecord(error) ? String(error.message ?? JSON.stringify(error)) : "response.failed";
    }
  }
  return undefined;
};

type ToolCall = { id: string; type: string; function: { name: string; arguments: string } };

/** A chat completion rebuilt from its stream chunks, as the non-streamed reply would be. */
export const chatCompletionFromEvents = (events: ReadonlyArray<unknown>) => {
  let content = "";
  const reasoning: Partial<Record<(typeof REASONING_FIELDS)[number], string>> = {};
  const calls: Array<ToolCall> = [];
  let finishReason: unknown = null;
  let usage: unknown;
  const extra: Record<string, unknown> = {};
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (isRecord(event.usage)) usage = event.usage;
    for (const [key, value] of Object.entries(event)) {
      if (!["id", "object", "created", "model", "choices", "usage"].includes(key)) {
        extra[key] = value;
      }
    }
    const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
    if (!isRecord(choice)) continue;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason;
    }
    const delta = isRecord(choice.delta) ? choice.delta : {};
    if (typeof delta.content === "string") content += delta.content;
    for (const field of REASONING_FIELDS) {
      const part = delta[field];
      if (typeof part === "string") reasoning[field] = (reasoning[field] ?? "") + part;
    }
    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (!isRecord(part)) continue;
      const index = typeof part.index === "number" ? part.index : calls.length;
      const call = (calls[index] ??= {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      });
      if (typeof part.id === "string" && part.id !== "") call.id = part.id;
      const fn = isRecord(part.function) ? part.function : {};
      if (typeof fn.name === "string") call.function.name += fn.name;
      if (typeof fn.arguments === "string") call.function.arguments += fn.arguments;
    }
  }
  const toolCalls = calls.filter((call) => call !== undefined);
  return {
    ...extra,
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        message: {
          role: "assistant",
          content: content === "" ? null : content,
          ...Object.fromEntries(Object.entries(reasoning).filter(([, value]) => value !== "")),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  };
};

/**
 * The Responses reply a stream ended with, from its `response.completed` event. Some servers leave
 * that event's `output` empty; the items then come from the `response.output_item.done` events.
 */
export const responseFromEvents = (events: ReadonlyArray<unknown>): Json | undefined => {
  const final = events
    .toReversed()
    .find(
      (event): event is Json & { response: Json } =>
        isRecord(event) &&
        (event.type === "response.completed" || event.type === "response.incomplete") &&
        isRecord(event.response),
    );
  if (final === undefined) return undefined;
  const output = final.response.output;
  if (Array.isArray(output) && output.length > 0) return final.response;
  const items = events.flatMap((event) =>
    isRecord(event) && event.type === "response.output_item.done" && isRecord(event.item)
      ? [event.item]
      : [],
  );
  return { ...final.response, output: items };
};
