// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import { assert, it } from "@effect/vitest";
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@alstead/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";

import { CODEX_T3_NAMESPACE } from "./codex-local.ts";
import { PI_DIRECT_TOOLS } from "./pi.ts";
import {
  answerToolCall,
  type LocalHarness,
  localBase,
  makeSample,
  type McpToolUseCase,
} from "./run.ts";
import { FULL_TOOL_PROFILE, loadToolProfile } from "./tool-profile.ts";

const TEMPLATES: Readonly<Record<LocalHarness, string>> = {
  pi: "pi",
  opencode: "opencode",
  codex: "codex-local",
};
const read = (name: string) =>
  NodeZlib.gunzipSync(
    NodeFS.readFileSync(new URL(`./templates/${name}.json.gz`, import.meta.url)),
  ).toString("utf8");
const options = (deviceAccess: boolean) => ({
  model: "openai-compatible:qwen3-coder:30b" as const,
  deviceAccess,
  profile: FULL_TOOL_PROFILE,
});
const heading = T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim().split("\n")[0] ?? "";

it("ships local templates that carry no capture machine's paths", () => {
  for (const name of Object.values(TEMPLATES)) {
    const text = read(name);
    assert.notMatch(text, /workshop-capture-|\/tmp\/work|\/agent\/repos/, name);
    assert.include(text, "linked through Workshop's inference gateway", name);
  }
});

it.effect("builds every local harness from its template, with device access on and off", () =>
  Effect.gen(function* () {
    for (const [harness, name] of Object.entries(TEMPLATES) as Array<[LocalHarness, string]>) {
      for (const deviceAccess of [true, false]) {
        const base = yield* localBase(harness, read(name), options(deviceAccess));
        const devices = base.t3.some((tool) => tool.name.endsWith("__device_open"));
        assert.strictEqual(devices, deviceAccess, `${harness} device tools`);
        if (harness === "codex") {
          const tools = (base.responses?.body.tools ?? []) as ReadonlyArray<{
            readonly name?: string;
            readonly tools?: ReadonlyArray<unknown>;
          }>;
          const namespace = tools.find((tool) => tool.name === CODEX_T3_NAMESPACE);
          assert.lengthOf(namespace?.tools ?? [], base.t3.length);
          assert.include(JSON.stringify(base.responses), heading);
        } else {
          assert.include(base.pi?.system, heading, harness);
        }
        if (harness === "pi") {
          // Pi declares three Workshop tools; tool_search loads the rest.
          const declared = (base.pi?.tools ?? []).map((tool) => tool.function.name);
          assert.deepStrictEqual(
            declared.filter((tool) => tool.startsWith("mcp__")),
            PI_DIRECT_TOOLS.map((tool) => `mcp__t3-code__${tool}`),
          );
          assert.strictEqual(declared.at(-1), "tool_search");
          assert.strictEqual(base.deferred.length, base.t3.length - PI_DIRECT_TOOLS.length);
        }
      }
    }
  }),
);

it.effect("builds every local harness for the lean profile from this checkout's module", () =>
  Effect.gen(function* () {
    const lean = yield* Effect.promise(() => loadToolProfile("lean"));
    assert.include(lean.instructions, heading);
    assert.notInclude(lean.instructions, "html_render");
    for (const [harness, name] of Object.entries(TEMPLATES) as Array<[LocalHarness, string]>) {
      for (const deviceAccess of [true, false]) {
        const base = yield* localBase(harness, read(name), {
          ...options(deviceAccess),
          profile: lean,
        });
        const names = base.t3.map((tool) => tool.name.replace(/^mcp__t3-code__/, ""));
        assert.isTrue(names.every(lean.includes), harness);
        assert.include(names, "delegate_task", harness);
        // A lean session holds no browser or devices and gets no visuals text.
        const prompt = JSON.stringify(harness === "codex" ? base.responses : base.pi?.system);
        assert.include(prompt, "delegate_task", harness);
        for (const absent of ["html_render", "preview_status", "device_open"]) {
          assert.notInclude(prompt, absent, `${harness} ${absent}`);
        }
      }
    }
  }),
);

it.effect("asks a local model to reason only when the run names an effort", () =>
  Effect.gen(function* () {
    for (const [harness, name] of Object.entries(TEMPLATES) as Array<[LocalHarness, string]>) {
      const plain = yield* localBase(harness, read(name), options(true));
      const high = yield* localBase(harness, read(name), { ...options(true), effort: "high" });
      if (harness === "codex") {
        assert.notProperty(plain.responses?.body, "reasoning");
        assert.deepNestedInclude(high.responses?.body, { "reasoning.effort": "high" });
      } else {
        assert.isUndefined(plain.pi?.effort, harness);
        assert.strictEqual(high.pi?.effort, "high", harness);
      }
    }
  }),
);

it.effect("counts a call to a Workshop tool Pi has not loaded as an unknown tool", () =>
  Effect.gen(function* () {
    const model = "openai-compatible:qwen3-coder:30b" as const;
    const testCase: McpToolUseCase = {
      id: "pi-deferred-call",
      area: "orchestration",
      kind: "control",
      pattern: "deferred tool called before tool_search",
      experience: "Pi rejects a deferred tool until tool_search loads it.",
      setup: { role: "top" },
      prompt: "Tell the review thread to start.",
      expect: {},
    };
    const sample = makeSample(testCase, yield* localBase("pi", read("pi"), options(true)));
    const config = {
      apiKey: "",
      model,
      effort: "high",
      shellReasons: false,
      maxSteps: 6,
      shellModel: model,
    } as const;
    const send = (id: string) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: "mcp__t3-code__alstead_thread_send",
        input: { threadId: "thread-1", message: "Start the review." },
      });
    const rejected = yield* send("a");
    assert.isTrue(rejected.is_error);
    assert.strictEqual(sample.validity.unknownTool, 1);
    yield* answerToolCall(sample, config, {
      type: "tool_use",
      id: "b",
      name: "tool_search",
      input: { query: "send a message to a thread" },
    });
    yield* send("c");
    assert.strictEqual(sample.validity.calls, 3);
    assert.strictEqual(sample.validity.unknownTool, 1);
    assert.strictEqual(sample.validity.schemaInvalid, 0);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
