import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  DEFAULT_SPEECH_SLOP_TO_PROMPT_INSTRUCTIONS,
  type EnvironmentSpeechPostProcessingRequest,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { resolveSpeechPostProcessingModelSelection } from "@alstead/shared/serverSettings";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { buildTranscriptionPostProcessingPrompt } from "../textGeneration/TranscriptionPostProcessing.ts";
import { applySpeechAliases } from "./customWords.ts";
import {
  isFillerOnlyTranscript,
  sanitizePostProcessedTranscript,
} from "./postProcessingGuardrails.ts";
import { SpeechOperationError } from "./SpeechService.ts";

export class SpeechPostProcessing extends Context.Service<
  SpeechPostProcessing,
  {
    readonly process: (
      input: EnvironmentSpeechPostProcessingRequest,
    ) => Effect.Effect<{ readonly text: string }, SpeechOperationError>;
  }
>()("@alstead/server/speech/postProcessing/SpeechPostProcessing") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;
  return SpeechPostProcessing.of({
    process: Effect.fn("SpeechPostProcessing.process")(
      function* (input) {
        if (input.transcript.trim().length === 0) return { text: input.transcript };
        const intent = input.options.intent ?? "cleanup";
        if (intent === "prompt" && isFillerOnlyTranscript(input.transcript)) {
          return { text: "" };
        }
        const settings = yield* settingsService.getSettings;
        const providers = Option.isSome(providerRegistry)
          ? yield* providerRegistry.value.listInstances.pipe(
              Effect.flatMap((instances) =>
                Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
              ),
              Effect.orElseSucceed(() => []),
            )
          : undefined;
        const { mode, customInstructions } = input.options.speechPostProcessingPrompt;
        const instructions =
          intent === "prompt"
            ? DEFAULT_SPEECH_SLOP_TO_PROMPT_INSTRUCTIONS
            : (mode === "custom" ? customInstructions.trim() : "") ||
              DEFAULT_SPEECH_POST_PROCESSING_PROMPT;
        // Providers run in a working directory; cleanup must not read a checkout.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "alstead-voice-cleanup-" });
        const generated = yield* textGeneration.generateTranscriptionPostProcessing({
          cwd,
          prompt: buildTranscriptionPostProcessingPrompt(
            instructions,
            input.transcript,
            input.draft,
            input.options.speechCorrectionWord,
            intent,
          ),
          modelSelection: resolveSpeechPostProcessingModelSelection(settings, providers),
        });
        const sanitized = sanitizePostProcessedTranscript(
          input.transcript,
          generated.transcription,
          intent,
        );
        const resolved = sanitized.ok ? sanitized.text : sanitized.fallbackText;
        return {
          text:
            resolved.length > 0
              ? applySpeechAliases(resolved, input.options.speechCustomWords)
              : resolved,
        };
      },
      Effect.scoped,
      Effect.mapError((cause) => new SpeechOperationError({ operation: "post-processing", cause })),
    ),
  });
});

export const layer = Layer.effect(SpeechPostProcessing, make);
