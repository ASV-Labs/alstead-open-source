import {
  EnvironmentId,
  InferenceServerId,
  ThreadId,
  type InferenceThreadLastRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";

import { createInferenceAtoms } from "./inference.ts";
import type { AtomCommandResult } from "./runtime.ts";

type LastResult = AtomCommandResult<{ readonly last: InferenceThreadLastRequest | null }, never>;

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

const request = (completedAt: string): InferenceThreadLastRequest => ({
  serverId: InferenceServerId.make("rtx"),
  model: "qwen",
  completedAt,
  promptTokens: 1_000,
  cachedPromptTokens: 800,
  completionTokens: 50,
  queueWaitMs: 0,
  ttftMs: 300,
  decodeTokensPerSecond: 40,
});

function harness() {
  const answers: Array<(result: LastResult) => void> = [];
  const command = {
    label: "test:thread-inference-request",
    run: () => new Promise<LastResult>((resolve) => answers.push(resolve)),
  };
  const atoms = createInferenceAtoms<never, never>({
    configValueAtom: () => Atom.make(null),
    inferenceServersValueAtom: () => Atom.make(null),
    getInferenceUsage: command,
    getThreadInferenceRequest: command,
  } as unknown as Parameters<typeof createInferenceAtoms<never, never>>[0]);
  const registry = AtomRegistry.make();
  const atom = atoms.threadInferenceRequestAtom({ environmentId, threadId });
  registry.mount(atom);
  const answer = (last: InferenceThreadLastRequest) =>
    Effect.suspend(() => {
      answers.shift()!(AsyncResult.success({ last }));
      return AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
    });
  return { registry, atom, answer, pending: () => answers.length };
}

describe("threadInferenceRequestAtom", () => {
  it.effect("keeps the shown request while a refresh reads a newer one", () =>
    Effect.gen(function* () {
      const { registry, atom, answer, pending } = harness();
      expect(pending()).toBe(1);
      yield* answer(request("2026-11-08T10:00:00.000Z"));
      expect(AsyncResult.getOrElse(registry.get(atom), () => null)?.last?.completedAt).toBe(
        "2026-11-08T10:00:00.000Z",
      );

      registry.refresh(atom);
      const refreshing = registry.get(atom);
      expect(refreshing.waiting).toBe(true);
      expect(AsyncResult.getOrElse(refreshing, () => null)?.last?.completedAt).toBe(
        "2026-11-08T10:00:00.000Z",
      );

      yield* answer(request("2026-11-08T10:05:00.000Z"));
      const refreshed = registry.get(atom);
      expect(refreshed.waiting).toBe(false);
      expect(AsyncResult.getOrElse(refreshed, () => null)?.last?.completedAt).toBe(
        "2026-11-08T10:05:00.000Z",
      );
    }),
  );
});

describe("computerHardwareAtom", () => {
  it.effect("reads the hardware once the server reports it, not on every config push", () =>
    Effect.gen(function* () {
      const hardware = { totalMemoryBytes: 64 * 1024 ** 3, unifiedMemory: true, gpus: [] };
      const config = Atom.make<unknown>(null);
      let reads = 0;
      const atoms = createInferenceAtoms<never, never>({
        configValueAtom: () => config,
        inferenceServersValueAtom: () => Atom.make(null),
        getComputerHardware: {
          label: "test:computer-hardware",
          run: () => {
            reads++;
            return Promise.resolve(AsyncResult.success(hardware));
          },
        },
      } as unknown as Parameters<typeof createInferenceAtoms<never, never>>[0]);
      const registry = AtomRegistry.make();
      const atom = atoms.computerHardwareAtom(environmentId);
      registry.mount(atom);
      const read = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });

      // An older server, or one whose config hasn't arrived, is never asked.
      expect(yield* read).toBeNull();
      const withCapability = (serverVersion: string) => ({
        environment: { serverVersion, capabilities: { computerHardware: true } },
      });
      registry.set(config, withCapability("1.1.12"));
      expect(yield* read).toEqual(hardware);
      registry.set(config, withCapability("1.1.13"));
      expect(yield* read).toEqual(hardware);
      expect(reads).toBe(1);
    }),
  );
});
