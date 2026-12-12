import { assert, it } from "@effect/vitest";

import { emptyValidity, type CallMetrics, type Validity } from "./harness-metrics.ts";
import { piToolSearch, piToolSearchResult } from "./pi.ts";
import {
  addressSecrets,
  displayServer,
  profileComparison,
  reportMarkdown,
  runReport,
} from "./report.ts";
import {
  chatCompletionFromEvents,
  EventStreamReader,
  responseFromEvents,
  streamError,
} from "./stream.ts";
import {
  FULL_TOOL_PROFILE,
  LEAN_PROFILE_MODULE,
  loadToolProfile,
  ToolProfileUnavailableError,
} from "./tool-profile.ts";

const sse = (...events: ReadonlyArray<unknown>) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

it("times the first streamed token across chunks that split lines anywhere", () => {
  const reader = new EventStreamReader(1_000);
  const text = sse(
    { choices: [{ index: 0, delta: { role: "assistant" } }] },
    { choices: [{ index: 0, delta: { reasoning_content: "Thinking" } }] },
    { choices: [{ index: 0, delta: { content: "Hi" } }] },
  );
  const cut = text.indexOf("Thinking") + 3;
  reader.push(text.slice(0, cut), 1_100);
  assert.isUndefined(reader.firstTokenMs);
  reader.push(text.slice(cut), 1_250);
  reader.push("data: [DONE]\n\n", 1_300);
  reader.end(1_300);
  // A role-only chunk is not a token; the reasoning chunk is, once its line is complete.
  assert.strictEqual(reader.firstTokenMs, 250);
  assert.lengthOf(reader.events, 3);
});

it("rebuilds a chat completion from its chunks, tool calls by index", () => {
  const completion = chatCompletionFromEvents([
    { id: "c", choices: [{ index: 0, delta: { content: "Let me " } }] },
    { id: "c", choices: [{ index: 0, delta: { content: "check." } }] },
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", function: { name: "mcp__t3-code__", arguments: "" } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { name: "task_status", arguments: '{"t' } }],
          },
        },
      ],
    },
    {
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'askId":"x"}' } }] } },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 9 } },
  ]);
  assert.deepStrictEqual(completion, {
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "Let me check.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "mcp__t3-code__task_status", arguments: '{"taskId":"x"}' },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 1200, completion_tokens: 9 },
  });
});

it("takes a Responses reply from its final event, or its items when that event has none", () => {
  const item = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "OK" }],
  };
  const done = { type: "response.output_item.done", output_index: 0, item };
  const usage = { input_tokens: 10, output_tokens: 1 };
  assert.deepStrictEqual(
    responseFromEvents([
      done,
      { type: "response.completed", response: { id: "r", output: [item], usage } },
    ]),
    { id: "r", output: [item], usage },
  );
  assert.deepStrictEqual(
    responseFromEvents([done, { type: "response.completed", response: { id: "r", output: [] } }]),
    { id: "r", output: [item] },
  );
  assert.isUndefined(responseFromEvents([done]));
  assert.strictEqual(
    streamError([{ type: "response.failed", response: { error: { message: "context full" } } }]),
    "context full",
  );
  assert.strictEqual(streamError([{ error: { message: "model not found" } }]), "model not found");
});

const call = (promptTokens: number, firstTokenMs?: number): CallMetrics => ({
  promptTokens,
  cachedTokens: 0,
  wallMs: 1_000,
  ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
});
const validity = (overrides: Partial<Validity>): Validity => ({ ...emptyValidity(), ...overrides });
const row = (
  id: string,
  pass: boolean,
  metrics: ReadonlyArray<CallMetrics>,
  valid: Partial<Validity>,
) => ({ id, pass, metrics, validity: validity(valid) });

const meta = (toolProfile: string) => ({
  harness: "pi",
  toolProfile,
  model: "qwen3-coder:30b",
  commit: "abc123",
  baseUrl: "http://user:pass@localhost:11434/v1?key=secret#x",
});

it("reports prompt tokens, validity, empty replies and time to first token for a run", () => {
  const report = runReport(meta("full"), [
    row("a", true, [call(1000, 400), call(1500, 200)], { calls: 2, codeErrors: 1 }),
    row("a", false, [call(1100, 600)], { calls: 2, unknownTool: 1, emptyReplies: 1 }),
    { id: "b", pass: false, error: "Model server 500" },
  ]);
  assert.strictEqual(report.modelServer, "http://localhost:11434/v1");
  assert.strictEqual(report.cases, 2);
  assert.strictEqual(report.samples, 3);
  assert.strictEqual(report.errors, 1);
  assert.strictEqual(report.passRate, 0.5);
  assert.strictEqual(report.promptTokens.firstRequestMean, 1050);
  assert.strictEqual(report.promptTokens.perCallMean, 1200);
  assert.strictEqual(report.validity.calls, 4);
  // A code cell that did not parse is an invalid call, as an unknown tool is.
  assert.strictEqual(report.validity.validRate, 0.5);
  assert.strictEqual(report.emptyReplies, 1);
  assert.strictEqual(report.ttftSeconds.firstRequestMedian, 0.4);
  assert.strictEqual(report.ttftSeconds.allMedian, 0.4);
  assert.isUndefined(report.ttftSeconds.serverReportedMedian);
  assert.notInclude(JSON.stringify(report), "secret");
  assert.notInclude(JSON.stringify(report), "pass@");
});

// Five cases, two samples each, three tool calls per sample: 30 calls, enough for a verdict.
const runOf = (
  profile: string,
  tokens: number,
  invalid: Partial<Validity> = {},
  ids = ["a", "b", "c", "d", "e"],
) =>
  runReport(
    meta(profile),
    ids.flatMap((id, index) =>
      [0, 1].map((sample) =>
        row(id, true, [call(tokens + index * 1_000)], {
          calls: 3,
          ...(index === 0 && sample === 0 ? invalid : {}),
        }),
      ),
    ),
  );

it("adopts lean only when it cuts prompt tokens with no drop in tool-call validity", () => {
  const full = runOf("full", 10_000);
  const [kept] = profileComparison([full, runOf("lean", 6_000)]);
  assert.strictEqual(kept?.sharedCases, 5);
  assert.deepStrictEqual(kept?.samples, { full: 10, lean: 10 });
  assert.strictEqual(kept?.validityChange, 0);
  assert.isBelow(kept?.tokenChange ?? 0, 0);
  assert.strictEqual(kept?.verdict, "yes");
  const [drops] = profileComparison([full, runOf("lean", 6_000, { schemaInvalid: 1 })]);
  assert.isFalse(drops?.leanHolds);
  assert.strictEqual(drops?.verdict, "no");
  // A run with no lean partner gets no comparison row.
  assert.deepStrictEqual(profileComparison([full]), []);
  const markdown = reportMarkdown([runOf("lean", 6_000), full]);
  assert.include(markdown, "| pi | full | qwen3-coder:30b | 10 | 100.0% | 12000 |");
  assert.include(markdown, "| pi | qwen3-coder:30b | 5 | 10 / 10 |");
  assert.include(markdown, "| yes |");
  assert.isBelow(markdown.indexOf("| pi | full |"), markdown.indexOf("| pi | lean |"));
  // Pi's tool_search ranking is the eval's own, and the report says so.
  assert.include(markdown, "BM25");
});

it("compares full and lean only on the cases both finished", () => {
  // Lean skipped the long case "f", which would otherwise make full look far larger.
  const full = runReport(meta("full"), [
    ...["a", "b", "c", "d", "e"].flatMap((id) =>
      [0, 1].map(() => row(id, true, [call(10_000)], { calls: 3 })),
    ),
    row("f", true, [call(90_000)], { calls: 3 }),
  ]);
  const lean = runReport(
    meta("lean"),
    ["a", "b", "c", "d", "e"].flatMap((id) =>
      [0, 1, 2].map(() => row(id, true, [call(10_000)], { calls: 3 })),
    ),
  );
  const [entry] = profileComparison([full, lean]);
  assert.strictEqual(entry?.sharedCases, 5);
  assert.strictEqual(entry?.unsharedCases, 1);
  assert.strictEqual(entry?.tokenChange, 0);
  assert.strictEqual(entry?.verdict, "no");
});

it("calls too few samples instead of a verdict", () => {
  const full = runReport(meta("full"), [row("a", true, [call(10_000)], { calls: 10 })]);
  const lean = runReport(meta("lean"), [row("a", true, [call(6_000)], { calls: 10 })]);
  const [entry] = profileComparison([full, lean]);
  assert.isTrue(entry?.leanHolds);
  assert.strictEqual(entry?.verdict, "too few samples");
  const elsewhere = runReport({ ...meta("lean"), baseUrl: "http://gpu-box:11434/v1" }, [
    row("a", true, [call(6_000)], { calls: 10 }),
  ]);
  assert.strictEqual(
    profileComparison([full, elsewhere])[0]?.verdict,
    "not comparable: different model servers",
  );
});

it("shows only a model server's address", () => {
  assert.strictEqual(displayServer("http://localhost:11434/v1/"), "http://localhost:11434/v1");
  assert.strictEqual(displayServer("not a url"), "(unparsed address)");
  assert.isUndefined(displayServer(undefined));
});

it("finds the credentials in a model server address, for redacting errors", () => {
  assert.deepStrictEqual(addressSecrets("http://me:p%40ss@gpu-box:11434/v1?key=k1"), [
    "me",
    "me",
    "p%40ss",
    "p@ss",
    "k1",
    "k1",
  ]);
  assert.deepStrictEqual(addressSecrets("http://localhost:11434/v1"), []);
  assert.deepStrictEqual(addressSecrets(undefined), []);
});

it("loads the full profile always, and lean only from the profile module", async () => {
  assert.strictEqual(await loadToolProfile("full"), FULL_TOOL_PROFILE);
  const missing = await loadToolProfile("lean", () => Promise.reject(new Error("not found"))).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.instanceOf(missing, ToolProfileUnavailableError);
  assert.include(String(missing), "--tool-profile full");
  const asked: Array<string> = [];
  const lean = await loadToolProfile("lean", async (specifier) => {
    asked.push(specifier);
    return {
      isMcpToolInProfile: (name: string, profile: string) =>
        profile === "lean" && name === "delegate_task",
      LEAN_ORCHESTRATION_INSTRUCTIONS: "## Lean",
    };
  });
  assert.deepStrictEqual(asked, [LEAN_PROFILE_MODULE]);
  assert.isTrue(lean.includes("delegate_task"));
  assert.isFalse(lean.includes("t3_thread_list"));
  assert.strictEqual(lean.instructions, "## Lean");
  const broken = await loadToolProfile("lean", async () => ({})).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.instanceOf(broken, ToolProfileUnavailableError);
});

it("loads Pi's deferred tools by search, best matches first, as Pi words the result", () => {
  const tools = [
    { name: "mcp__t3-code__schedule_task", description: "Create persistent scheduled work." },
    { name: "mcp__t3-code__request_secret", description: "Ask the user for a secret token." },
    { name: "mcp__t3-code__t3_thread_list", description: "List threads." },
  ];
  const found = piToolSearch(tools, "secret token");
  assert.deepStrictEqual(
    found.map((tool) => tool.name),
    ["mcp__t3-code__request_secret"],
  );
  assert.lengthOf(piToolSearch(tools, "task thread", 1), 1);
  assert.deepStrictEqual(piToolSearch(tools, "nothing matches"), []);
  assert.strictEqual(
    piToolSearchResult(found),
    "Loaded 1 tools. They are available from your next call:\n- mcp__t3-code__request_secret: Ask the user for a secret token.",
  );
});
