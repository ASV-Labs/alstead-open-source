import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@alstead/contracts";
import type { ProviderInstance } from "@alstead/provider-core/server/driver";
import { createModelSelection } from "@alstead/shared/model";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";

const codexId = ProviderInstanceId.make("codex");
const localId = ProviderInstanceId.make("pi_local");
const pi = ProviderDriverKind.make("pi");

const snapshot = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  overrides: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-08T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const instanceFor = (
  provider: ServerProvider,
  calls: Array<ModelSelection>,
  prompts: Array<string>,
): ProviderInstance =>
  ({
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    continuationIdentity: {
      driverKind: provider.driver,
      continuationKey: `${provider.instanceId}:test`,
    },
    displayName: undefined,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(provider) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("Only cleanup is expected"),
      generatePrContent: () => Effect.die("Only cleanup is expected"),
      generateBranchName: () => Effect.die("Only cleanup is expected"),
      generateThreadTitle: () => Effect.die("Only cleanup is expected"),
      generateReviewGuide: () => Effect.die("Only cleanup is expected"),
      generateTranscriptionPostProcessing: (input) =>
        Effect.sync(() => {
          calls.push(input.modelSelection);
          prompts.push(input.prompt);
          return { transcription: `cleaned by ${provider.instanceId}` };
        }),
    }),
  }) satisfies ProviderInstance;

const cleanUp = (input: {
  readonly markLocal: boolean;
  readonly local?: Partial<ServerProvider>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly intent?: "cleanup" | "prompt";
  readonly transcript?: string;
  readonly customPrompt?: { mode: "default" | "custom"; customInstructions: string };
}) =>
  Effect.gen(function* () {
    const calls: Array<ModelSelection> = [];
    const prompts: Array<string> = [];
    const local = snapshot(localId, pi, {
      models: [
        { slug: "default", name: "Default", isCustom: false, capabilities: null },
        { slug: "glm-4.6", name: "GLM 4.6", isCustom: false, capabilities: null },
      ],
      ...(input.markLocal ? { inference: "local" as const } : {}),
      ...input.local,
    });
    const codex = snapshot(codexId, ProviderDriverKind.make("codex"), {});
    const instances = [instanceFor(codex, calls, prompts), instanceFor(local, calls, prompts)];
    const registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] = {
      getInstance: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    };
    const layer = SpeechPostProcessing.layer.pipe(
      Layer.provideMerge(TextGeneration.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("No link lookup expected"),
          }),
        ),
      ),
      Layer.provideMerge(
        ServerSettings.layerTest({
          providerInstances: {
            [localId]: {
              driver: pi,
              enabled: true,
              ...(input.markLocal ? { inference: "local" as const } : {}),
            },
          },
          ...input.settings,
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    const result = yield* Effect.gen(function* () {
      const postProcessing = yield* SpeechPostProcessing.SpeechPostProcessing;
      return yield* postProcessing.process({
        options: {
          speechCustomWords: [],
          speechPostProcessingPrompt: input.customPrompt ?? {
            mode: "default",
            customInstructions: "",
          },
          ...(input.intent ? { intent: input.intent } : {}),
        },
        transcript: input.transcript ?? "um so add the local model switch",
        draft: { text: "", selection: { start: 0, end: 0 } },
      });
    }).pipe(Effect.provide(layer), Effect.result);
    return { calls, prompts, result };
  });

describe("transcript cleanup with local models", () => {
  it.effect("goes to a ready local model while cleanup and text generation are automatic", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* cleanUp({ markLocal: true });
      expect(calls).toEqual([{ instanceId: localId, model: "glm-4.6" }]);
      expect(Result.isSuccess(result) && result.success.text).toBe("cleaned by pi_local");
    }),
  );

  it.effect("fails instead of reaching a cloud instance when no local model is ready", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* cleanUp({ markLocal: true, local: { status: "error" } });
      expect(calls).toEqual([]);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );

  it.effect("honours a picked cleanup model, even the built-in text generation model", () =>
    Effect.gen(function* () {
      const builtIn = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;
      const other = createModelSelection(codexId, "gpt-5");
      const pinnedBuiltIn = yield* cleanUp({
        markLocal: true,
        settings: { speechPostProcessingModelSelection: builtIn },
      });
      const pinnedOther = yield* cleanUp({
        markLocal: true,
        settings: { speechPostProcessingModelSelection: other },
      });
      expect(pinnedBuiltIn.calls).toEqual([builtIn]);
      expect(pinnedOther.calls).toEqual([other]);
    }),
  );

  it.effect("follows the configured models unchanged when nothing is marked local", () =>
    Effect.gen(function* () {
      const picked = createModelSelection(codexId, "gpt-5");
      const automatic = yield* cleanUp({ markLocal: false });
      const pinned = yield* cleanUp({
        markLocal: false,
        settings: { speechPostProcessingModelSelection: picked },
      });
      expect(automatic.calls).toEqual([DEFAULT_SERVER_SETTINGS.textGenerationModelSelection]);
      expect(pinned.calls).toEqual([picked]);
    }),
  );

  it.effect(
    "uses Slop-to-Prompt instructions when intent is prompt, decoupled from custom cleanup instructions",
    () =>
      Effect.gen(function* () {
        const { prompts, result } = yield* cleanUp({
          markLocal: true,
          intent: "prompt",
          customPrompt: { mode: "custom", customInstructions: "NEVER USE THIS IN PROMPT MODE" },
        });
        expect(Result.isSuccess(result)).toBe(true);
        expect(prompts[0]).toContain("dictation-to-prompt structurer");
        expect(prompts[0]).not.toContain("NEVER USE THIS IN PROMPT MODE");
      }),
  );

  it.effect(
    "short-circuits filler-only transcripts in prompt mode without invoking the model",
    () =>
      Effect.gen(function* () {
        const { calls, result } = yield* cleanUp({
          markLocal: true,
          intent: "prompt",
          transcript: "um uh like okay",
        });
        expect(calls).toEqual([]);
        expect(Result.isSuccess(result) && result.success.text).toBe("");
      }),
  );
});
