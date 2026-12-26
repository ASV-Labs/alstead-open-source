import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@alstead/contracts";
import type { ProviderTextGeneration } from "@alstead/provider-core/server/textGeneration";
import { TextGenerationError } from "@alstead/contracts";
import {
  canRunTextGeneration,
  hasLocalProviderInstance,
  isImplicitTextGenerationSelection,
  localTextGenerationModelSelection,
  withLowReasoningOption,
} from "@alstead/shared/serverSettings";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { orderProviderSnapshots } from "../provider/providerStatusCache.ts";
import type { ProviderInstance } from "@alstead/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@alstead/provider-core/server/textGeneration";

/**
 * TextGeneration - Service tag for commit and change request text generation.
 */
export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "@alstead/server/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  /**
   * Background writing goes to a ready local instance until the user picks a
   * model, and a chosen model that cannot run moves to a local one. Once any
   * instance is marked local, the "local" fallback never reaches the cloud and
   * reports an error instead. Users who mark nothing keep the requested model.
   */
  const resolveSelection = (
    operation: TextGenerationOp,
    requested: ModelSelection,
    projectId: ProjectId | null,
    requireLocalOnly = false,
  ) =>
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read background writing settings.",
              cause,
            }),
        ),
      );
      if (requireLocalOnly) {
        const providers = orderProviderSnapshots(
          yield* registry.listInstances.pipe(
            Effect.flatMap((instances) =>
              Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
            ),
          ),
        );
        const canRun = (provider: ServerProvider) =>
          canRunTextGeneration(settings, projectId, provider);
        const local = localTextGenerationModelSelection(providers, canRun);
        if (local === null) {
          return yield* new TextGenerationError({
            operation,
            detail:
              "Local-only execution policy blocks background text generation because no local provider is ready.",
          });
        }
        return withLowReasoningOption(
          local,
          providers.find((provider) => provider.instanceId === local.instanceId),
        );
      }
      if (!hasLocalProviderInstance(settings)) return requested;
      const providers = orderProviderSnapshots(
        yield* registry.listInstances.pipe(
          Effect.flatMap((instances) =>
            Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
          ),
        ),
      );
      const canRun = (provider: ServerProvider) =>
        canRunTextGeneration(settings, projectId, provider);
      const requestedProvider = providers.find(
        (provider) => provider.instanceId === requested.instanceId,
      );
      if (
        !isImplicitTextGenerationSelection(settings, requested) &&
        ((requestedProvider !== undefined && canRun(requestedProvider)) ||
          settings.textGenerationFallback === "none")
      ) {
        return requested;
      }
      const local = localTextGenerationModelSelection(providers, canRun);
      // Only a model Workshop chose; one the user picked keeps the options they gave it.
      if (local !== null) {
        return withLowReasoningOption(
          local,
          providers.find((provider) => provider.instanceId === local.instanceId),
        );
      }
      if (settings.textGenerationFallback !== "any") {
        return yield* new TextGenerationError({
          operation,
          detail:
            "No local model is ready for background writing. Start your local provider, or allow any provider as the fallback in Settings.",
        });
      }
      return requested;
    });

  const resolveTextGeneration = (
    operation: TextGenerationOp,
    input: {
      readonly modelSelection: ModelSelection;
      readonly projectId?: ProjectId | null | undefined;
      readonly requireLocalOnly?: boolean | undefined;
    },
  ) =>
    resolveSelection(
      operation,
      input.modelSelection,
      input.projectId ?? null,
      input.requireLocalOnly === true,
    ).pipe(
      Effect.flatMap((modelSelection) =>
        resolveInstance(registry, operation, modelSelection.instanceId).pipe(
          Effect.map((textGeneration) => ({ textGeneration, modelSelection })),
        ),
      ),
    );

  return TextGeneration.of({
    generateCommitMessage: (input) =>
      resolveTextGeneration("generateCommitMessage", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          textGeneration.generateCommitMessage({ ...input, modelSelection }),
        ),
      ),
    generatePrContent: (input) =>
      resolveTextGeneration("generatePrContent", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          textGeneration.generatePrContent({ ...input, modelSelection }),
        ),
      ),
    generateBranchName: (input) =>
      resolveTextGeneration("generateBranchName", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          textGeneration.generateBranchName({ ...input, modelSelection }),
        ),
      ),
    generateReviewGuide: (input) =>
      resolveTextGeneration("generateReviewGuide", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          textGeneration.generateReviewGuide({ ...input, modelSelection }),
        ),
      ),
    generateTranscriptionPostProcessing: (input) =>
      resolveTextGeneration("generateTranscriptionPostProcessing", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          textGeneration.generateTranscriptionPostProcessing({ ...input, modelSelection }),
        ),
      ),
    generateThreadTitle: (input) =>
      resolveTextGeneration("generateThreadTitle", input).pipe(
        Effect.flatMap(({ textGeneration, modelSelection }) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              modelSelection,
              linkedContext,
            });
          }),
        ),
      ),
  });
});

export const layer = Layer.effect(TextGeneration, make);
