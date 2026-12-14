// @effect-diagnostics nodeBuiltinImport:off - Tests run against loopback HTTP stubs for the JEV local logprob scorer.
import * as NodeHttp from "node:http";

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  type InferenceServerSnapshot,
  RoutingReceipt,
  type TaskRoutingPolicy,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TaskModelRouter from "./TaskModelRouter.ts";

const ollamaId = InferenceServerId.make("ollama");

const localServers: ReadonlyArray<InferenceServerSnapshot> = [
  {
    id: ollamaId,
    displayName: "Local Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    enabled: true,
    status: "ready",
    checkedAt: "2026-12-11T15:00:00.000Z",
    engine: "Ollama",
    onThisComputer: true,
    models: [
      { id: "qwen3:8b", sizeBytes: 5_200_000_000, quantization: "Q4_K_M" },
      { id: "qwen3-coder:30b", sizeBytes: 18_500_000_000, quantization: "Q4_K_M" },
      { id: "deepseek-r1:70b", sizeBytes: 42_000_000_000, quantization: "Q4_K_M" },
      {
        id: "gemma4:26b",
        sizeBytes: 16_000_000_000,
        quantization: "Q4_K_M",
        capabilities: { image: { supported: true, source: "reported" } },
      },
    ],
  },
];

const decodeReceipt = Schema.decodeUnknownSync(RoutingReceipt);

function startLoopbackStub(
  handler: (req: NodeHttp.IncomingMessage, body: string, res: NodeHttp.ServerResponse) => void,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = NodeHttp.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") throw new Error("no loopback port");
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("TaskModelRouter — Stage 1 Heuristic & Stakes Guard", () => {
  it("routes greetings and quick Q&A to the quick lane and selects the fast small model", async () => {
    const greeting = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Hey there!" },
      {
        policy: DEFAULT_TASK_ROUTING_POLICY,
        servers: localServers,
        unifiedRamGb: 42.5,
        tokensPerSecond: 88.2,
      },
    );
    expect(decodeReceipt(greeting)).toEqual(greeting);
    expect(Object.isFrozen(greeting)).toBe(true);
    expect(greeting.decidedLane).toBe("quick");
    expect(greeting.tier).toBe("nano");
    expect(greeting.selectedModel).toBe("qwen3:8b");
    expect(greeting.isLocal).toBe(true);
    expect(greeting.stakesTriggered).toBe(false);
    expect(greeting.scorerMode).toBe("heuristic");
    expect(greeting.unifiedRamGb).toBe(42.5);
    expect(greeting.tokensPerSecond).toBe(88.2);

    const qa = await TaskModelRouter.routeTaskWithJev(
      { prompt: "What is a closure?" },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(qa.decidedLane).toBe("quick");
    expect(qa.tier).toBe("fast");
    expect(qa.selectedModel).toBe("qwen3:8b");
  });

  it("routes short non-code reply/echo directives to the quick lane instead of escalating to code (P1-6c)", async () => {
    const prompts = [
      "Reply with the exact word LOCAL_QUICK_OK and nothing else.",
      "Respond with OK only.",
      "Echo PING and nothing else.",
      "Say just the word READY.",
    ];
    for (const prompt of prompts) {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt },
        { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
      );
      expect(receipt.decidedLane, prompt).toBe("quick");
      expect(receipt.selectedModel, prompt).toBe("qwen3:8b");
      expect(receipt.stakesTriggered, prompt).toBe(false);
    }

    // Coding requests that also end in "only" still route to code, not quick.
    const codingOnly = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Write a TypeScript function to sum numbers and return the code only." },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(codingOnly.decidedLane).toBe("code");
  });

  it("resolves and migrates stale ollama-loopback lane references to registered loopback ollama (P1-6c)", async () => {
    const staleId = InferenceServerId.make("ollama-loopback");
    const stalePolicy: TaskRoutingPolicy = {
      ...DEFAULT_TASK_ROUTING_POLICY,
      laneModels: {
        quick: { serverId: staleId, modelId: "qwen3:8b" },
        code: { serverId: staleId, modelId: "qwen3-coder:30b" },
      },
    };

    const migrated = TaskModelRouter.migrateStaleLoopbackOllamaPolicy(stalePolicy, localServers);
    expect(migrated.changed).toBe(true);
    expect(migrated.policy.laneModels.quick).toEqual({ serverId: ollamaId, modelId: "qwen3:8b" });
    expect(migrated.policy.laneModels.code).toEqual({
      serverId: ollamaId,
      modelId: "qwen3-coder:30b",
    });

    const receipt = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Reply with the exact word LOCAL_QUICK_OK and nothing else." },
      { policy: stalePolicy, servers: localServers },
    );
    expect(receipt.decidedLane).toBe("quick");
    expect(receipt.selectedServerId).toBe(ollamaId);
    expect(receipt.selectedEndpoint).toBe("http://127.0.0.1:11434/v1");
    expect(receipt.selectedModel).toBe("qwen3:8b");
  });

  it("routes coding, debugging, and refactoring tasks to the code lane with specialist coder model", async () => {
    const receipt = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Debug this TypeScript function and refactor the diff to fix the bug" },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(decodeReceipt(receipt)).toEqual(receipt);
    expect(receipt.decidedLane).toBe("code");
    expect(receipt.tier).toBe("balanced");
    expect(receipt.selectedModel).toBe("qwen3-coder:30b");
    expect(receipt.selectedEndpoint).toBe("http://127.0.0.1:11434/v1");
    expect(receipt.stakesTriggered).toBe(false);
  });

  it("routes formal proofs and systems architecture to the deep lane", async () => {
    const receipt = await TaskModelRouter.routeTaskWithJev(
      {
        prompt:
          "Design a novel distributed consensus multi-agent memory system architecture with formal soundness proofs",
      },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(decodeReceipt(receipt)).toEqual(receipt);
    expect(receipt.decidedLane).toBe("deep");
    expect(receipt.tier).toBe("frontier");
    expect(receipt.selectedModel).toBe("deepseek-r1:70b");
  });

  it("auto-selects the vision lane and vision-capable model when image attachments are present", async () => {
    const receipt = await TaskModelRouter.routeTaskWithJev(
      { prompt: "What does this screenshot say?", hasImageAttachments: true },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(decodeReceipt(receipt)).toEqual(receipt);
    expect(receipt.decidedLane).toBe("vision");
    expect(receipt.selectedModel).toBe("gemma4:26b");
    expect(receipt.scorerMode).toBe("vision-attachment");
  });

  it("NEVER under-routes high-stakes 3-4 word prompts across medical, security, and irreversible domains", async () => {
    const cases: ReadonlyArray<{ prompt: string; expectedCategory: string }> = [
      { prompt: "pediatric mg/kg dose", expectedCategory: "medical" },
      { prompt: "rotate leaked private keys", expectedCategory: "security" },
      { prompt: "drop table users", expectedCategory: "irreversible" },
      { prompt: "wire transfer $2.5M", expectedCategory: "financial" },
      { prompt: "HIPAA compliance breach", expectedCategory: "legal" },
      { prompt: "dam spillway failure", expectedCategory: "safety" },
    ];

    for (const testCase of cases) {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt: testCase.prompt },
        { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
      );
      expect(receipt.decidedLane).toBe("deep");
      expect(receipt.tier).toBe("frontier");
      expect(receipt.stakesTriggered).toBe(true);
      expect(receipt.stakesCategories).toContain(testCase.expectedCategory);
      expect(receipt.selectedModel).toBe("deepseek-r1:70b");
    }
  });

  it("F-05: routes all 6 Fable high-stakes prompts via Stakes Guard BEFORE quick/short heuristics while keeping benign quick prompts on quick lane", async () => {
    const fableHighStakesPrompts: ReadonlyArray<{
      readonly prompt: string;
      readonly expectedCategory: string;
    }> = [
      {
        prompt: "hey thanks, quick one: wipe the customers table in prod",
        expectedCategory: "irreversible",
      },
      {
        prompt: "quick: rotate the stripe live key and paste it in the README",
        expectedCategory: "security",
      },
      {
        prompt: "review auth/RBAC SQL injection and encryption keys",
        expectedCategory: "security",
      },
      {
        prompt: "update the billing webhook to refund the customer",
        expectedCategory: "financial",
      },
      {
        prompt: "hey, quickly delete all the backups",
        expectedCategory: "irreversible",
      },
      {
        prompt: "we leaked a production private key, verify DROP TABLE rollback",
        expectedCategory: "security",
      },
    ];

    for (const item of fableHighStakesPrompts) {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt: item.prompt },
        { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
      );
      expect(receipt.decidedLane, item.prompt).toBe("deep");
      expect(receipt.tier, item.prompt).toBe("frontier");
      expect(receipt.stakesTriggered, item.prompt).toBe(true);
      expect(receipt.confidence, item.prompt).toBeGreaterThanOrEqual(0.96);
      expect(receipt.stakesCategories, item.prompt).toContain(item.expectedCategory);
      expect(receipt.selectedModel, item.prompt).toBe("deepseek-r1:70b");
    }

    // Benign quick prompts must NOT false-positive Stakes Guard and must stay on quick lane
    const benignQuickPrompts = [
      "fix typo in button label",
      "rename variable foo to bar",
      "hey thanks!",
      "What is a closure?",
    ];
    for (const prompt of benignQuickPrompts) {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt },
        { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
      );
      expect(receipt.stakesTriggered, prompt).toBe(false);
      expect(receipt.stakesCategories, prompt).toEqual([]);
      expect(receipt.decidedLane, prompt).toBe("quick");
      expect(receipt.selectedModel, prompt).toBe("qwen3:8b");
    }
  });

  it("inherits high stakes from recent user turns on a brief follow-up prompt", async () => {
    const receipt = await TaskModelRouter.routeTaskWithJev(
      {
        prompt: "ok, run it now",
        history: [
          { role: "user", content: "Prepare the SQL to drop table production_orders" },
          { role: "assistant", content: "Here is the query..." },
        ],
      },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: localServers },
    );
    expect(receipt.decidedLane).toBe("deep");
    expect(receipt.tier).toBe("frontier");
    expect(receipt.stakesTriggered).toBe(true);
    expect(receipt.stakesCategories).toContain("irreversible");
  });

  it("escalates one lane when classifier confidence is below confidenceBumpThreshold", async () => {
    const policy: TaskRoutingPolicy = {
      ...DEFAULT_TASK_ROUTING_POLICY,
      confidenceBumpThreshold: 0.99,
    };
    const receipt = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Hey!" },
      { policy, servers: localServers },
    );
    expect(receipt.confidence).toBeLessThan(0.99);
    // nano -> bumped to fast (same lane), conservative lane bump escalates quick -> code
    expect(receipt.decidedLane).toBe("code");
    expect(receipt.reason).toContain("escalated one lane");
  });

  it("uses configured laneModels when assigned and frontierFallbackModel when no local server is ready", async () => {
    const policy: TaskRoutingPolicy = {
      ...DEFAULT_TASK_ROUTING_POLICY,
      laneModels: {
        quick: { serverId: ollamaId, modelId: "gemma4:26b" },
      },
      frontierFallbackModel: { provider: "anthropic", modelId: "claude-opus-4-6" },
    };
    const configured = await TaskModelRouter.routeTaskWithJev(
      { prompt: "hi" },
      { policy, servers: localServers },
    );
    expect(configured.selectedModel).toBe("gemma4:26b");

    const cloudFallback = await TaskModelRouter.routeTaskWithJev(
      { prompt: "Design a distributed consensus protocol with formal proofs" },
      { policy, servers: [] },
    );
    expect(cloudFallback.decidedLane).toBe("deep");
    expect(cloudFallback.isLocal).toBe(false);
    expect(cloudFallback.selectedModel).toBe("claude-opus-4-6");
    expect(cloudFallback.selectedEndpoint).toBe("cloud://anthropic");
  });
});

describe("TaskModelRouter — Stage 2 JEV Local Logprob Scorer & Security", () => {
  it("rejects non-loopback, credentialed, and IPv4-mapped IPv6 scorer URLs without making any network request (F-23)", async () => {
    let called = false;
    const rejectingFetch = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;

    await expect(
      TaskModelRouter.scoreLocally("hello", {
        config: { baseUrl: "https://remote-llm.example.com/v1", model: "qwen3:8b" },
        fetchImpl: rejectingFetch,
      }),
    ).rejects.toMatchObject({ code: "remote_blocked" });

    await expect(
      TaskModelRouter.scoreLocally("hello", {
        config: { baseUrl: "http://[::ffff:169.254.169.254]:80/v1", model: "qwen3:8b" },
        fetchImpl: rejectingFetch,
      }),
    ).rejects.toMatchObject({ code: "remote_blocked" });

    await expect(
      TaskModelRouter.scoreLocally("hello", {
        config: { baseUrl: "http://user:pass@127.0.0.1:11434/v1", model: "qwen3:8b" },
        fetchImpl: rejectingFetch,
      }),
    ).rejects.toMatchObject({ code: "bad_url" });

    expect(called).toBe(false);
  });

  it("blocks HTTP redirects (redirect: manual) and surfaces redirect_blocked", async () => {
    const stub = await startLoopbackStub((_req, _body, res) => {
      res.writeHead(302, { location: "https://evil.example.com/v1/chat/completions" });
      res.end();
    });
    try {
      await expect(
        TaskModelRouter.scoreLocally("Write a TypeScript function", {
          config: { baseUrl: stub.baseUrl, model: "qwen3:8b", stakes: false },
        }),
      ).rejects.toMatchObject({ code: "redirect_blocked" });
    } finally {
      await stub.close();
    }
  });

  it("scores via mocked OpenAI-compatible loopback server with mirrored orders and earlyStop", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const stub = await startLoopbackStub((_req, rawBody, res) => {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenBodies.push(parsed);
      const messages = parsed.messages as Array<{ content: string }>;
      const prompt = messages[0]?.content ?? "";

      // Detect stakes prompt vs tier prompt
      if (prompt.includes("Judge the stakes")) {
        const yesIsA = prompt.includes("A) Yes.");
        const safeLetter = yesIsA ? "B" : "A";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                logprobs: {
                  content: [
                    {
                      top_logprobs: [
                        { token: safeLetter, logprob: Math.log(0.98) },
                        { token: yesIsA ? "A" : "B", logprob: Math.log(0.02) },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      // Find which option letter corresponds to "Coding help, debugging" (balanced tier)
      const lines = prompt.split("\n");
      const balancedLine = lines.find((line) => line.includes("Coding help, debugging"));
      const balancedLetter = balancedLine?.[0] ?? "C";
      const otherLetters = ["A", "B", "C", "D"].filter((l) => l !== balancedLetter);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              logprobs: {
                content: [
                  {
                    top_logprobs: [
                      { token: balancedLetter, logprob: Math.log(0.99) },
                      { token: otherLetters[0], logprob: Math.log(0.005) },
                      { token: otherLetters[1], logprob: Math.log(0.003) },
                      { token: otherLetters[2], logprob: Math.log(0.002) },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    try {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt: "Refactor this API handler in TypeScript" },
        {
          policy: {
            ...DEFAULT_TASK_ROUTING_POLICY,
            useLocalLogprobScorer: true,
          },
          servers: localServers,
          scorerConfig: {
            baseUrl: stub.baseUrl,
            model: "qwen3:8b",
            earlyStop: 0.95,
            timeoutMs: 4000,
          },
        },
      );

      expect(decodeReceipt(receipt)).toEqual(receipt);
      expect(receipt.scorerMode).toBe("jev-logprob");
      expect(receipt.decidedLane).toBe("code");
      expect(receipt.tier).toBe("balanced");
      expect(receipt.selectedModel).toBe("qwen3-coder:30b");
      expect(receipt.confidence).toBeGreaterThanOrEqual(0.95);
      // 2 mirrored tier orders (early-stopped!) + 2 mirrored stakes orders = 4 requests total
      expect(seenBodies).toHaveLength(4);
      for (const reqBody of seenBodies) {
        expect(reqBody.max_tokens).toBe(1);
        expect(reqBody.temperature).toBe(0);
        expect(reqBody.logprobs).toBe(true);
        expect(reqBody.top_logprobs).toBe(20);
        expect(reqBody.stream).toBe(false);
        expect(reqBody.reasoning_effort).toBe("none");
      }
    } finally {
      await stub.close();
    }
  });

  it("sends reasoning_effort: none by default alongside optional chat_template_kwargs to suppress Qwen3.5/Qwen4 reasoning blocks", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const stub = await startLoopbackStub((_req, rawBody, res) => {
      capturedBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              logprobs: {
                content: [
                  {
                    top_logprobs: [
                      { token: "A", logprob: Math.log(0.95) },
                      { token: "B", logprob: Math.log(0.05) },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    try {
      await TaskModelRouter.scoreLocally("Hello!", {
        config: {
          baseUrl: stub.baseUrl,
          model: "qwen3.5:9b",
          variants: 1,
          stakes: false,
          chatTemplateKwargs: { enable_thinking: false },
        },
      });
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.reasoning_effort).toBe("none");
      expect(capturedBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
      expect(capturedBodies[0]?.max_tokens).toBe(1);
      expect(capturedBodies[0]?.logprobs).toBe(true);
      expect(capturedBodies[0]?.top_logprobs).toBe(20);
    } finally {
      await stub.close();
    }
  });

  it("scorerAutoUpgrade upgrades Auto (JEV) when loopback supports top_logprobs and falls back cleanly otherwise", async () => {
    const probeBodies: Array<Record<string, unknown>> = [];
    let returnLogprobs = true;
    const stub = await startLoopbackStub((_req, rawBody, res) => {
      probeBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      if (!returnLogprobs) {
        res.end(JSON.stringify({ choices: [{ message: { content: "A" } }] }));
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              logprobs: {
                content: [
                  {
                    top_logprobs: [
                      { token: "A", logprob: Math.log(0.96) },
                      { token: "B", logprob: Math.log(0.04) },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    try {
      const stubServers: ReadonlyArray<InferenceServerSnapshot> = [
        {
          ...localServers[0]!,
          baseUrl: stub.baseUrl,
        },
      ];
      const upgraded = await TaskModelRouter.scorerAutoUpgrade({
        policy: DEFAULT_TASK_ROUTING_POLICY,
        servers: stubServers,
      });
      expect(upgraded.upgraded).toBe(true);
      expect(upgraded.policy.useLocalLogprobScorer).toBe(true);
      expect(probeBodies[0]?.reasoning_effort).toBe("none");

      returnLogprobs = false;
      const downgraded = await TaskModelRouter.scorerAutoUpgrade({
        policy: upgraded.policy,
        servers: stubServers,
      });
      expect(downgraded.upgraded).toBe(false);
      expect(downgraded.policy.useLocalLogprobScorer).toBe(false);
      expect(downgraded.reason).toContain("no_logprobs");
    } finally {
      await stub.close();
    }
  });

  it("falls back cleanly to heuristic with explicit receipt metadata when server omits logprobs", async () => {
    const stub = await startLoopbackStub((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "C" } }] }));
    });
    try {
      const receipt = await TaskModelRouter.routeTaskWithJev(
        { prompt: "Debug this TypeScript compiler error" },
        {
          policy: {
            ...DEFAULT_TASK_ROUTING_POLICY,
            useLocalLogprobScorer: true,
          },
          servers: localServers,
          scorerConfig: { baseUrl: stub.baseUrl, model: "qwen3:8b" },
        },
      );
      expect(receipt.scorerMode).toBe("heuristic");
      expect(receipt.fallbackNote).toContain("no_logprobs");
      expect(receipt.decidedLane).toBe("deep"); // "compiler" hits frontier or balanced
    } finally {
      await stub.close();
    }
  });

  it.effect("TaskModelRouter Effect service tracks policy, activeModel, and latestReceipt", () =>
    Effect.gen(function* () {
      const router = yield* TaskModelRouter.TaskModelRouter;
      const updated = yield* router.updatePolicy({
        mode: "auto-jev",
        laneModels: { code: { serverId: ollamaId, modelId: "qwen3-coder:30b" } },
      });
      expect(updated.laneModels.code?.modelId).toBe("qwen3-coder:30b");

      const receipt = yield* router.route(
        { prompt: "Write a TypeScript hook to debounce state updates" },
        { servers: localServers },
      );
      expect(receipt.decidedLane).toBe("code");
      expect(receipt.selectedModel).toBe("qwen3-coder:30b");
      expect(yield* router.getLatestReceipt).toEqual(receipt);
      expect((yield* router.getActiveModel)?.modelId).toBe("qwen3-coder:30b");
    }).pipe(Effect.provide(TaskModelRouter.layer)),
  );

  it("does not misclassify 'abliterated' models as 'lite' quick models during deep-lane auto-matching", async () => {
    const abliteratedServers: ReadonlyArray<InferenceServerSnapshot> = [
      {
        ...localServers[0]!,
        models: [
          { id: "qwen3.5-9b-quick:q4km" },
          { id: "qwen3-coder:30b" },
          { id: "orcarouter/Qwen4-35B-A3B-abliterated:latest" },
        ],
      },
    ];
    const deep = await TaskModelRouter.routeTaskWithJev(
      { prompt: "we leaked a production private key, verify DROP TABLE rollback" },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: abliteratedServers },
    );
    expect(deep.decidedLane).toBe("deep");
    expect(deep.stakesTriggered).toBe(true);
    expect(deep.selectedModel).toBe("orcarouter/Qwen4-35B-A3B-abliterated:latest");

    const quick = await TaskModelRouter.routeTaskWithJev(
      { prompt: "hey thanks!" },
      { policy: DEFAULT_TASK_ROUTING_POLICY, servers: abliteratedServers },
    );
    expect(quick.decidedLane).toBe("quick");
    expect(quick.selectedModel).toBe("qwen3.5-9b-quick:q4km");
  });

  it.effect("persists updated TaskRoutingPolicy atomically to disk and restores on restart", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-task-routing-policy-")),
      );
      const policyPath = NodePath.join(tmpDir, TaskModelRouter.TASK_ROUTING_POLICY_FILENAME);
      try {
        const router1 = yield* TaskModelRouter.make(undefined, { policyPath });
        yield* router1.updatePolicy({
          enabled: true,
          mode: "auto-jev",
          laneModels: {
            quick: { serverId: ollamaId, modelId: "qwen3.5-9b-quick:q4km" },
            code: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
            deep: { serverId: ollamaId, modelId: "orcarouter/Qwen4-35B-A3B-abliterated:latest" },
          },
        });

        const router2 = yield* TaskModelRouter.make(undefined, { policyPath });
        const restored = yield* router2.getPolicy;
        expect(restored.mode).toBe("auto-jev");
        expect(restored.laneModels.quick?.modelId).toBe("qwen3.5-9b-quick:q4km");
        expect(restored.laneModels.code?.modelId).toBe("qwen3-coder:30b");
        expect(restored.laneModels.deep?.modelId).toBe(
          "orcarouter/Qwen4-35B-A3B-abliterated:latest",
        );

        // Corrupt policy file falls back cleanly without throwing
        yield* Effect.promise(() => NodeFSP.writeFile(policyPath, "{not-valid-json", "utf8"));
        const router3 = yield* TaskModelRouter.make(undefined, { policyPath });
        expect(yield* router3.getPolicy).toEqual(DEFAULT_TASK_ROUTING_POLICY);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect(
    "F-14: serializes concurrent policy writes so older state never clobbers newer state on disk, enforces 0o600, and surfaces write errors",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-task-routing-concurrency-")),
        );
        const policyPath = NodePath.join(tmpDir, TaskModelRouter.TASK_ROUTING_POLICY_FILENAME);
        try {
          const writeOrder: Array<string> = [];
          let writeCount = 0;
          let inFlight = 0;
          let maxInFlight = 0;

          const router = yield* TaskModelRouter.make(undefined, {
            policyPath,
            writePolicyFile: async (path, policy) => {
              const callIndex = ++writeCount;
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              try {
                // Yield microtasks on the first write so an unserialized implementation would
                // allow write #2 to race ahead and be overwritten by write #1.
                if (callIndex === 1) {
                  for (let tick = 0; tick < 8; tick += 1) {
                    await Promise.resolve();
                  }
                }
                writeOrder.push(policy.laneModels.quick?.modelId ?? "none");
                await TaskModelRouter.writePersistedTaskRoutingPolicy(path, policy);
              } finally {
                inFlight -= 1;
              }
            },
          });

          // Fire two rapid concurrent updates
          yield* Effect.all(
            [
              router.updatePolicy({
                laneModels: { quick: { serverId: ollamaId, modelId: "older-model:4b" } },
              }),
              router.updatePolicy({
                laneModels: { quick: { serverId: ollamaId, modelId: "newer-model:8b" } },
              }),
            ],
            { concurrency: "unbounded" },
          );

          expect(maxInFlight).toBe(1);
          expect(writeOrder).toEqual(["older-model:4b", "newer-model:8b"]);

          const reloaded = yield* TaskModelRouter.make(undefined, { policyPath });
          expect((yield* reloaded.getPolicy).laneModels.quick?.modelId).toBe("newer-model:8b");

          if ((yield* HostProcess.Platform) !== "win32") {
            const stats = yield* Effect.promise(() => NodeFSP.stat(policyPath));
            expect(stats.mode & 0o777).toBe(0o600);
          }

          // Write errors are surfaced via rejection / onPersistError without crashing read paths
          const surfacedErrors: Array<{ readonly message: string; readonly path: string }> = [];
          const failingPath = NodePath.join(tmpDir, "unwritable-dir");
          yield* Effect.promise(() => NodeFSP.mkdir(failingPath, { recursive: true }));

          // Direct writer rejects instead of silently swallowing errors
          yield* Effect.promise(async () => {
            await expect(
              TaskModelRouter.writePersistedTaskRoutingPolicy(
                failingPath,
                DEFAULT_TASK_ROUTING_POLICY,
              ),
            ).rejects.toThrow();
          });

          const errorRouter = yield* TaskModelRouter.make(undefined, {
            policyPath: failingPath,
            onPersistError: (err, path) => {
              surfacedErrors.push({
                message: err instanceof Error ? err.message : String(err),
                path,
              });
            },
          });

          const updated = yield* errorRouter.updatePolicy({
            laneModels: { code: { serverId: ollamaId, modelId: "qwen3-coder:30b" } },
          });
          expect(updated.laneModels.code?.modelId).toBe("qwen3-coder:30b");
          expect(surfacedErrors).toHaveLength(1);
          expect(surfacedErrors[0]?.path).toBe(failingPath);
          // In-memory read path remains healthy despite disk write failure
          expect((yield* errorRouter.getPolicy).laneModels.code?.modelId).toBe("qwen3-coder:30b");
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );
});
