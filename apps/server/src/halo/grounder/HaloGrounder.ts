/**
 * HaloGrounder — Dedicated visual grounding service for HALO's dual-model
 * Planner + Grounder architecture.
 *
 * Resolves a visual grounding backend from Alstead's registered
 * `InferenceServerRegistry` (local Ollama, a separate MLX / llama.cpp / Ollama
 * sidecar server, or a LAN inference host), evaluates unified-memory co-residency
 * headroom to surface model-thrashing warnings, and executes bounded,
 * redirect-free `/chat/completions` vision grounding requests through
 * `InferenceAdmission`.
 *
 * @module halo/grounder/HaloGrounder
 */
import type {
  HaloGrounderStatus,
  HaloRect,
  HaloSettings,
  InferenceServerId,
  InferenceServerModel,
  InferenceServerSnapshot,
  LoadedLocalModel,
  UnifiedMemoryTelemetry,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as InferenceAdmission from "../../inference/InferenceAdmission.ts";
import { getSharedTaskRoutingRuntime } from "../../inference/InferenceGateway.ts";
import * as InferenceServerRegistry from "../../inference/InferenceServerRegistry.ts";
import { isStrictLoopbackUrl } from "../../inference/loopbackUrl.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  buildGroundingPrompt,
  parseGroundingResponse,
  resolveGrounderProfile,
  scoreGrounderModelCandidate,
  type GrounderCoordSpace,
  type ResolvedGrounderProfile,
} from "./GroundingModelProfiles.ts";

const GROUNDING_TIMEOUT = Duration.seconds(20);
const GROUNDING_MAX_TOKENS = 160;
const MAX_REPLY_BYTES = 128 * 1024;

export class HaloGrounderError extends Schema.TaggedError<HaloGrounderError>()(
  "HaloGrounderError",
  {
    stage: Schema.Literals(["resolve", "admission", "transport", "parse"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return super.message;
  }
}

export const isHaloGrounderError = Schema.is(HaloGrounderError);

export interface GrounderCoResidencyContext {
  readonly memory: Pick<
    UnifiedMemoryTelemetry,
    "availableGb" | "totalGb" | "pressure" | "vramTotalGb" | "vramUsedGb" | "unifiedMemory"
  >;
  readonly loadedModels: ReadonlyArray<Pick<LoadedLocalModel, "modelId" | "serverId">>;
}

export interface ResolvedGrounderBackend {
  readonly serverId: InferenceServerId;
  readonly serverName: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: InferenceServerModel;
  readonly profile: ResolvedGrounderProfile;
  readonly memoryWarning: string | null;
}

export interface VisualGroundInput {
  readonly settings: HaloSettings;
  readonly target: string;
  readonly role?: string | undefined;
  readonly regionHint?: string | undefined;
  readonly pngBase64: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly isCropPass?: boolean | undefined;
}

export type VisualGroundResult =
  | {
      readonly found: true;
      readonly pixelX: number;
      readonly pixelY: number;
      readonly bboxPixels?: HaloRect | undefined;
      readonly confidence: number;
      readonly rawCoordSpace: GrounderCoordSpace;
      readonly serverId: string;
      readonly modelId: string;
      readonly profile: ResolvedGrounderProfile;
      readonly latencyMs: number;
      readonly memoryWarning: string | null;
    }
  | {
      readonly found: false;
      readonly reason: string;
      readonly serverId: string;
      readonly modelId: string;
      readonly profile: ResolvedGrounderProfile;
      readonly latencyMs: number;
      readonly memoryWarning: string | null;
    };

export type GrounderModelInvoker = (input: {
  readonly backend: ResolvedGrounderBackend;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly pngBase64: string;
}) => Effect.Effect<string, HaloGrounderError>;

const ChatReplySchema = Schema.Struct({
  choices: Schema.NonEmptyArray(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({
        content: Schema.optional(
          Schema.NullOr(
            Schema.Union([
              Schema.String,
              Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
            ]),
          ),
        ),
        reasoning: Schema.optional(Schema.NullOr(Schema.String)),
        reasoning_content: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
});
const decodeChatReply = Schema.decodeUnknownOption(Schema.fromJsonString(ChatReplySchema));

interface ExtractedChatReply {
  readonly content: string | null;
  readonly reasoning: string | null;
  readonly finishReason: string | null;
}

function extractChatReply(rawBody: string): ExtractedChatReply | null {
  const decoded = decodeChatReply(rawBody);
  if (Option.isNone(decoded)) return null;
  const choice = decoded.value.choices[0];
  const rawContent = choice.message.content;
  let content: string | null = null;
  if (typeof rawContent === "string") {
    content = rawContent;
  } else if (Array.isArray(rawContent)) {
    content = rawContent.map((part) => part.text ?? "").join("");
  }
  const reasoningParts = [choice.message.reasoning, choice.message.reasoning_content].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return {
    content,
    reasoning: reasoningParts.length > 0 ? reasoningParts.join("\n") : null,
    finishReason: choice.finish_reason ?? null,
  };
}

function estimateCoResidencyWarning(
  snapshot: InferenceServerSnapshot,
  model: InferenceServerModel,
  coResidency: GrounderCoResidencyContext | undefined,
): string | null {
  if (!coResidency || !isStrictLoopbackUrl(snapshot.baseUrl)) return null;
  const alreadyResident = coResidency.loadedModels.some(
    (entry) =>
      entry.modelId === model.id &&
      (entry.serverId === undefined || entry.serverId === snapshot.id),
  );
  if (alreadyResident) return null;

  const fit = InferenceAdmission.evaluateMemoryFitGuardrail({
    model,
    memory: coResidency.memory,
    contextTokens: 4_096,
    alreadyResident: false,
  });
  if (fit.action === "allow") return null;
  return (
    fit.reason ??
    `Loading ${model.id} alongside currently resident local model(s) may trigger model swapping. Consider a smaller grounder or a dedicated inference server.`
  );
}

/**
 * Pure server + model selector over `InferenceServerRegistry` snapshots.
 * Supports explicit `grounderServerId` / `grounderModel` overrides as well as
 * automatic loopback-first selection of the best installed grounding/vision model.
 */
export function selectGrounderBackend(
  snapshots: ReadonlyArray<InferenceServerSnapshot>,
  serverApiKeys: Readonly<Record<string, { readonly enabled: boolean; readonly apiKey: string }>>,
  settings: Pick<
    HaloSettings,
    "grounderMode" | "grounderServerId" | "grounderModel" | "grounderProfile"
  >,
  coResidency?: GrounderCoResidencyContext | undefined,
): ResolvedGrounderBackend | null {
  if (settings.grounderMode === "off" || settings.grounderMode === "ax_only") {
    return null;
  }

  const readyServers = snapshots.filter((snap) => {
    const cfg = serverApiKeys[snap.id];
    const enabled = cfg ? cfg.enabled : snap.enabled;
    if (!enabled || snap.status !== "ready") return false;
    if (snap.apiProtocols && !snap.apiProtocols.includes("chat-completions")) return false;
    return snap.models.length > 0;
  });

  if (readyServers.length === 0) return null;

  const preferredServers = settings.grounderServerId
    ? readyServers.filter((snap) => snap.id === settings.grounderServerId)
    : [...readyServers].toSorted((a, b) => {
        const aLoop = isStrictLoopbackUrl(a.baseUrl) ? 1 : 0;
        const bLoop = isStrictLoopbackUrl(b.baseUrl) ? 1 : 0;
        return bLoop - aLoop;
      });

  if (preferredServers.length === 0) return null;

  const requestedModel = settings.grounderModel?.trim();
  if (requestedModel) {
    for (const snap of preferredServers) {
      const exact = snap.models.find(
        (m) => m.id === requestedModel || m.id.endsWith(`/${requestedModel}`),
      );
      if (!exact) continue;
      const endpoint = InferenceServerRegistry.parseBaseUrl(snap.baseUrl);
      if ("error" in endpoint) continue;
      return {
        serverId: snap.id,
        serverName: snap.displayName,
        baseUrl: endpoint.base,
        apiKey: serverApiKeys[snap.id]?.apiKey.trim() ?? "",
        model: exact,
        profile: resolveGrounderProfile(exact.id, settings.grounderProfile),
        memoryWarning: estimateCoResidencyWarning(snap, exact, coResidency),
      };
    }
    return null;
  }

  let best:
    | {
        readonly score: number;
        readonly loopback: boolean;
        readonly snap: InferenceServerSnapshot;
        readonly base: string;
        readonly model: InferenceServerModel;
      }
    | undefined;

  for (const snap of preferredServers) {
    const endpoint = InferenceServerRegistry.parseBaseUrl(snap.baseUrl);
    if ("error" in endpoint) continue;
    const loopback = isStrictLoopbackUrl(snap.baseUrl);
    for (const model of snap.models) {
      const score = scoreGrounderModelCandidate(model);
      if (score === null) continue;
      const totalScore = score + (loopback ? 5 : 0);
      if (!best || totalScore > best.score) {
        best = { score: totalScore, loopback, snap, base: endpoint.base, model };
      }
    }
  }

  if (!best) return null;

  return {
    serverId: best.snap.id,
    serverName: best.snap.displayName,
    baseUrl: best.base,
    apiKey: serverApiKeys[best.snap.id]?.apiKey.trim() ?? "",
    model: best.model,
    profile: resolveGrounderProfile(best.model.id, settings.grounderProfile),
    memoryWarning: estimateCoResidencyWarning(best.snap, best.model, coResidency),
  };
}

export class HaloGrounder extends Context.Service<
  HaloGrounder,
  {
    readonly inspectStatus: (
      settings: HaloSettings,
    ) => Effect.Effect<
      Pick<
        HaloGrounderStatus,
        | "available"
        | "resolvedServerId"
        | "resolvedServerName"
        | "resolvedModel"
        | "resolvedProfile"
        | "memoryWarning"
      >
    >;
    readonly groundVisual: (
      input: VisualGroundInput,
    ) => Effect.Effect<VisualGroundResult, HaloGrounderError>;
  }
>()("@alstead/server/halo/grounder/HaloGrounder") {}

export interface MakeHaloGrounderOptions {
  readonly resolveBackend?: (
    settings: HaloSettings,
  ) => Effect.Effect<ResolvedGrounderBackend | null>;
  readonly invokeModel?: GrounderModelInvoker;
  readonly now?: () => number;
}

const encodeChatBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const makeHaloGrounderWith = (options: MakeHaloGrounderOptions = {}) =>
  Effect.gen(function* () {
    const registryOpt = yield* Effect.serviceOption(
      InferenceServerRegistry.InferenceServerRegistry,
    );
    const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const admissionOpt = yield* Effect.serviceOption(InferenceAdmission.InferenceAdmission);
    const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
    const readNowMs: Effect.Effect<number> = options.now
      ? Effect.sync(options.now)
      : Clock.currentTimeMillis;

    const resolveBackendDefault = (
      haloSettings: HaloSettings,
    ): Effect.Effect<ResolvedGrounderBackend | null> =>
      Effect.gen(function* () {
        if (Option.isNone(registryOpt)) return null;
        const snapshots = yield* registryOpt.value.current;
        const serverSettingsOpt = Option.isSome(settingsOpt)
          ? yield* settingsOpt.value.getSettings.pipe(Effect.option)
          : Option.none();
        const serverMap: Record<string, { readonly enabled: boolean; readonly apiKey: string }> =
          {};
        if (Option.isSome(serverSettingsOpt)) {
          for (const [id, cfg] of Object.entries(serverSettingsOpt.value.inferenceServers)) {
            serverMap[id] = { enabled: cfg.enabled, apiKey: cfg.apiKey };
          }
        }
        const sharedTelemetry = getSharedTaskRoutingRuntime()?.telemetry;
        const coResidency: GrounderCoResidencyContext | undefined = sharedTelemetry
          ? yield* sharedTelemetry.getSnapshot().pipe(
              Effect.map((snap) => ({
                memory: snap.memory,
                loadedModels: snap.loadedModels,
              })),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
        return selectGrounderBackend(snapshots, serverMap, haloSettings, coResidency);
      });

    const resolveBackend = options.resolveBackend ?? resolveBackendDefault;

    const invokeModelDefault: GrounderModelInvoker = ({
      backend,
      systemPrompt,
      userPrompt,
      pngBase64,
    }) =>
      Effect.gen(function* () {
        if (Option.isNone(httpClientOpt)) {
          return yield* Effect.fail(
            new HaloGrounderError({
              stage: "transport",
              message: "HTTP client is unavailable for visual grounding.",
            }),
          );
        }

        const payload = encodeChatBody({
          model: backend.model.id,
          messages: [
            { role: "system", content: systemPrompt },
            {
              role: "user",
              content: [
                { type: "text", text: userPrompt },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${pngBase64}` },
                },
              ],
            },
          ],
          max_tokens: GROUNDING_MAX_TOKENS,
          temperature: 0,
          stream: false,
          // Avoid spending slow chain-of-thought tokens on simple coordinate localization.
          // Pass Ollama (`think`), OpenAI-compat (`reasoning_effort`), and vLLM/llama.cpp
          // (`chat_template_kwargs`) flags so hybrid-thinking VLMs suppress chain-of-thought.
          think: false,
          reasoning_effort: "none",
          chat_template_kwargs: { enable_thinking: false },
        });

        const request = HttpClientRequest.post(`${backend.baseUrl}/chat/completions`).pipe(
          HttpClientRequest.bodyText(payload, "application/json"),
          HttpClientRequest.setHeader("accept", "application/json"),
          backend.apiKey === "" ? (req) => req : HttpClientRequest.bearerToken(backend.apiKey),
        );

        const executeRequest = Effect.scoped(
          Effect.gen(function* () {
            if (Option.isSome(admissionOpt)) {
              yield* admissionOpt.value
                .admit({ serverId: backend.serverId, purpose: "interactive" })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new HaloGrounderError({
                        stage: "admission",
                        message: "Visual grounder admission queue rejected or timed out.",
                        cause,
                      }),
                  ),
                );
            }

            const response = yield* httpClientOpt.value.execute(request).pipe(
              // A redirect could carry the server's API key to an unregistered host.
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.timeout(GROUNDING_TIMEOUT),
              Effect.mapError(
                (cause) =>
                  new HaloGrounderError({
                    stage: "transport",
                    message: `Visual grounder request to ${backend.serverName} failed or timed out.`,
                    cause,
                  }),
              ),
            );

            if (response.status >= 300 && response.status < 400) {
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "transport",
                  message: `Refused HTTP ${response.status} redirect from grounder server ${backend.serverName}.`,
                }),
              );
            }
            if (response.status < 200 || response.status >= 300) {
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "transport",
                  message: `Visual grounder server ${backend.serverName} returned HTTP ${response.status}.`,
                }),
              );
            }

            const rawText = yield* InferenceServerRegistry.readCapped(
              response,
              MAX_REPLY_BYTES,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new HaloGrounderError({
                    stage: "transport",
                    message: "Failed to read visual grounder response body.",
                    cause,
                  }),
              ),
            );
            if (rawText === undefined) {
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "parse",
                  message: "Visual grounder response exceeded maximum byte limit.",
                }),
              );
            }
            const reply = extractChatReply(rawText);
            if (reply === null) {
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "parse",
                  message: "Visual grounder returned an unrecognized chat-completions payload.",
                }),
              );
            }
            const trimmedContent = reply.content?.trim() ?? "";
            if (trimmedContent.length === 0 && reply.reasoning !== null) {
              const reasonDetail =
                reply.finishReason === "length"
                  ? `exhausted max_tokens (${GROUNDING_MAX_TOKENS}) inside reasoning without emitting coordinates`
                  : "emitted only reasoning tokens without a final coordinate response";
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "parse",
                  message: `Visual grounder "${backend.model.id}" ${reasonDetail}. Select a non-thinking instruct or GUI grounder model (such as qwen3-vl:8b-instruct, qwen2.5vl:7b, or ui-tars).`,
                }),
              );
            }
            if (reply.content === null) {
              return yield* Effect.fail(
                new HaloGrounderError({
                  stage: "parse",
                  message: "Visual grounder returned an unrecognized chat-completions payload.",
                }),
              );
            }
            return reply.content;
          }),
        );

        return yield* executeRequest;
      });

    const invokeModel = options.invokeModel ?? invokeModelDefault;

    const inspectStatus = (haloSettings: HaloSettings) =>
      resolveBackend(haloSettings).pipe(
        Effect.map((backend) =>
          backend === null
            ? {
                available: false,
                resolvedServerId: null,
                resolvedServerName: null,
                resolvedModel: null,
                resolvedProfile: haloSettings.grounderProfile,
                memoryWarning: null,
              }
            : {
                available: true,
                resolvedServerId: backend.serverId,
                resolvedServerName: backend.serverName,
                resolvedModel: backend.model.id,
                resolvedProfile: backend.profile,
                memoryWarning: backend.memoryWarning,
              },
        ),
      );

    const groundVisual = (input: VisualGroundInput) =>
      Effect.gen(function* () {
        const startedAt = yield* readNowMs;
        const backend = yield* resolveBackend(input.settings);
        if (backend === null) {
          return yield* Effect.fail(
            new HaloGrounderError({
              stage: "resolve",
              message:
                "No ready vision-capable inference server/model is available for visual grounding. Configure a vision model in Ollama or another registered inference server.",
            }),
          );
        }

        const prompt = buildGroundingPrompt({
          profile: backend.profile,
          target: input.target,
          role: input.role,
          regionHint: input.regionHint,
          imageWidth: input.imageWidth,
          imageHeight: input.imageHeight,
          isCropPass: input.isCropPass,
        });

        const rawReply = yield* invokeModel({
          backend,
          systemPrompt: prompt.system,
          userPrompt: prompt.user,
          pngBase64: input.pngBase64,
        });

        const latencyMs = Math.max(0, Math.round((yield* readNowMs) - startedAt));
        const parsed = parseGroundingResponse(
          rawReply,
          backend.profile,
          input.imageWidth,
          input.imageHeight,
        );

        if (!parsed.found) {
          return {
            found: false as const,
            reason: parsed.reason,
            serverId: backend.serverId,
            modelId: backend.model.id,
            profile: backend.profile,
            latencyMs,
            memoryWarning: backend.memoryWarning,
          };
        }

        return {
          found: true as const,
          pixelX: parsed.pixelX,
          pixelY: parsed.pixelY,
          ...(parsed.bboxPixels ? { bboxPixels: parsed.bboxPixels } : {}),
          confidence: parsed.confidence,
          rawCoordSpace: parsed.rawCoordSpace,
          serverId: backend.serverId,
          modelId: backend.model.id,
          profile: backend.profile,
          latencyMs,
          memoryWarning: backend.memoryWarning,
        };
      });

    return HaloGrounder.of({
      inspectStatus,
      groundVisual,
    });
  });

export const layer = Layer.effect(HaloGrounder, makeHaloGrounderWith());
