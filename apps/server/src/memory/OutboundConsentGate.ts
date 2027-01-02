// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  InferenceServerId,
  isLocalProviderInstance,
  isPrivateNetworkAddress,
  type MemoryConsentPolicy,
  type MemoryConsentSettingsState,
  MemoryHubError,
  type MemoryHubCheckOutboundPromptResult,
  type MemoryHubResolveConsentInput,
  type MemoryHubResolveConsentResult,
  type MemoryItem,
  type MemoryOutboundConsentRequest,
  type MemoryOutboundDestination,
  type ModelSelection,
  type ServerSettings,
  TrimmedNonEmptyString,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as MemoryHubStore from "./MemoryHubStore.ts";

const decodeTrimmedNonEmpty = Schema.decodeUnknownSync(TrimmedNonEmptyString);

export const CONSENT_GRANT_TTL_MS = 10 * 60 * 1000;
const MAX_QUERY_PREVIEW_CHARS = 200;
const MAX_MEMORY_PREVIEW_CHARS = 160;

export interface OutboundProviderClassification {
  readonly isOutbound: boolean;
  readonly destination: MemoryOutboundDestination;
  readonly providerLabel: string;
}

export function classifyProviderOutboundTarget(input: {
  readonly modelSelection?: Pick<ModelSelection, "instanceId" | "model">;
  readonly settings?: Pick<ServerSettings, "providerInstances" | "inferenceServers">;
  readonly forceWebSearch?: boolean;
}): OutboundProviderClassification {
  const instanceId = input.modelSelection?.instanceId;
  const instance =
    instanceId !== undefined ? input.settings?.providerInstances?.[instanceId] : undefined;
  const inferenceServers = input.settings?.inferenceServers;

  const serverByInstance =
    instanceId !== undefined ? inferenceServers?.[InferenceServerId.make(instanceId)] : undefined;
  const isLocal =
    instance !== undefined
      ? isLocalProviderInstance(instance, inferenceServers)
      : serverByInstance !== undefined &&
        serverByInstance.enabled &&
        isPrivateNetworkAddress(serverByInstance.baseUrl);

  const providerLabel =
    instance?.displayName ?? (instanceId !== undefined ? String(instanceId) : "Cloud Provider");

  if (input.forceWebSearch === true) {
    return {
      isOutbound: true,
      destination: "web_search",
      providerLabel: isLocal ? "web_search" : providerLabel,
    };
  }

  return {
    isOutbound: !isLocal,
    destination: "cloud_provider",
    providerLabel,
  };
}

function truncatePreview(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isProviderTrusted(
  settings: MemoryConsentSettingsState,
  destination: MemoryOutboundDestination,
  providerLabel: string,
): boolean {
  if (settings.policy !== "allow_trusted_search") return false;
  const normalizedTarget = providerLabel.trim().toLowerCase();
  const trustedSet = new Set(settings.trustedProviders.map((p) => p.trim().toLowerCase()));
  if (destination === "web_search" && normalizedTarget === "web_search") {
    return settings.trustedProviders.length === 0 || trustedSet.has("web_search");
  }
  return trustedSet.has(normalizedTarget);
}

export interface OutboundTurnEnforcementResult {
  readonly status: "allowed" | "stripped";
  readonly allowedMemoryIds: ReadonlyArray<string>;
}

export interface OutboundConsentGateShape {
  readonly getPolicy: () => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly setPolicy: (input: {
    readonly policy: MemoryConsentPolicy;
    readonly trustedProviders?: ReadonlyArray<string>;
    readonly editLearningEnabled?: boolean | undefined;
  }) => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly checkOutboundPrompt: (input: {
    readonly prompt: string;
    readonly destination: MemoryOutboundDestination;
    readonly providerLabel: string;
    readonly selectedItems: ReadonlyArray<MemoryItem>;
  }) => Effect.Effect<MemoryHubCheckOutboundPromptResult, MemoryHubError>;
  readonly resolveConsent: (
    input: MemoryHubResolveConsentInput,
  ) => Effect.Effect<MemoryHubResolveConsentResult, MemoryHubError>;
  readonly enforceTurnOutbound: (input: {
    readonly destination: MemoryOutboundDestination;
    readonly providerLabel: string;
    readonly alternateProviderLabels?: ReadonlyArray<string>;
    readonly selectedItems: ReadonlyArray<MemoryItem>;
    readonly approvedConsentId?: string;
  }) => Effect.Effect<OutboundTurnEnforcementResult, MemoryHubError>;
}

export class OutboundConsentGate extends Context.Service<
  OutboundConsentGate,
  OutboundConsentGateShape
>()("@alstead/server/memory/OutboundConsentGate") {}

export const makeOutboundConsentGate = Effect.gen(function* () {
  const store = yield* MemoryHubStore.MemoryHubStore;

  const getPolicy: OutboundConsentGateShape["getPolicy"] = () => store.getConsentSettings();

  const setPolicy: OutboundConsentGateShape["setPolicy"] = (input) =>
    Effect.gen(function* () {
      const current = yield* store.getConsentSettings();
      return yield* store.setConsentSettings({
        policy: input.policy,
        trustedProviders: input.trustedProviders ?? current.trustedProviders,
        editLearningEnabled:
          input.editLearningEnabled !== undefined
            ? input.editLearningEnabled
            : current.editLearningEnabled !== false,
      });
    });

  const checkOutboundPrompt: OutboundConsentGateShape["checkOutboundPrompt"] = (input) =>
    Effect.gen(function* () {
      const settings = yield* store.getConsentSettings();
      if (settings.policy === "never_send_memories") {
        return {
          status: "stripped",
          selectedMemoryIds: [],
        } satisfies MemoryHubCheckOutboundPromptResult;
      }

      const memoryIds = input.selectedItems.map((item) => item.id);
      if (memoryIds.length === 0) {
        return {
          status: "allowed",
          selectedMemoryIds: [],
        } satisfies MemoryHubCheckOutboundPromptResult;
      }

      if (isProviderTrusted(settings, input.destination, input.providerLabel)) {
        return {
          status: "allowed",
          selectedMemoryIds: memoryIds,
        } satisfies MemoryHubCheckOutboundPromptResult;
      }

      const now = yield* DateTime.now;
      const expiresAt = DateTime.formatIso(
        DateTime.addDuration(now, Duration.millis(CONSENT_GRANT_TTL_MS)),
      );
      const consentId = decodeTrimmedNonEmpty(
        `cns_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      );

      yield* store.upsertConsentGrant({
        consentId,
        destination: input.destination,
        providerLabel: input.providerLabel,
        memoryIds,
        approved: false,
        singleUse: true,
        expiresAt,
      });

      const consentRequest: MemoryOutboundConsentRequest = {
        consentId,
        destination: input.destination,
        providerLabel: decodeTrimmedNonEmpty(input.providerLabel),
        queryPreview: truncatePreview(input.prompt, MAX_QUERY_PREVIEW_CHARS),
        memoryIds,
        memorySummaries: input.selectedItems.map((item) => ({
          id: item.id,
          category: item.category,
          title: item.title,
          preview: truncatePreview(item.content, MAX_MEMORY_PREVIEW_CHARS),
        })),
      };

      return {
        status: "needs_consent",
        selectedMemoryIds: memoryIds,
        consentRequest,
      } satisfies MemoryHubCheckOutboundPromptResult;
    });

  const resolveConsent: OutboundConsentGateShape["resolveConsent"] = (input) =>
    Effect.gen(function* () {
      const existing = yield* store.getConsentGrant(input.consentId);
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);

      if (existing === null) {
        return yield* new MemoryHubError({
          code: "consent_invalid",
          message: "Unknown or expired outbound memory consent request.",
        });
      }
      if (existing.consumedAt !== null) {
        return yield* new MemoryHubError({
          code: "consent_already_consumed",
          message: "This outbound memory consent request has already been used.",
        });
      }
      if (Date.parse(existing.expiresAt) <= nowMs) {
        return yield* new MemoryHubError({
          code: "consent_expired",
          message: "This outbound memory consent request has expired.",
        });
      }

      const destination = existing.destination;
      const providerLabel = existing.providerLabel;
      const memoryIds = existing.memoryIds;

      if (input.decision === "cancel") {
        return {
          consentId: input.consentId,
          approved: false,
          includeMemories: false,
        } satisfies MemoryHubResolveConsentResult;
      }

      if (input.decision === "send_without_memories") {
        const expiresAt = DateTime.formatIso(
          DateTime.addDuration(now, Duration.millis(CONSENT_GRANT_TTL_MS)),
        );
        const strippedGrant = yield* store.upsertConsentGrant({
          consentId: input.consentId,
          destination,
          providerLabel,
          memoryIds: [],
          approved: true,
          singleUse: true,
          expiresAt,
        });
        return {
          consentId: input.consentId,
          approved: true,
          includeMemories: false,
          approvedConsentId: decodeTrimmedNonEmpty(strippedGrant.consentId),
        } satisfies MemoryHubResolveConsentResult;
      }

      if (input.decision === "always_allow_provider") {
        const currentSettings = yield* store.getConsentSettings();
        if (currentSettings.policy === "never_send_memories") {
          return yield* new MemoryHubError({
            code: "consent_policy_locked",
            message:
              "Cannot permanently trust a provider while policy is set to never send memories.",
          });
        }
        const trimmedProvider = providerLabel.trim();
        const nextTrusted = [
          ...new Set([
            ...currentSettings.trustedProviders,
            ...(trimmedProvider ? [trimmedProvider] : []),
            ...(destination === "web_search" ? ["web_search"] : []),
          ]),
        ];
        yield* store.setConsentSettings({
          policy: "allow_trusted_search",
          trustedProviders: nextTrusted,
        });
      }

      const expiresAt = DateTime.formatIso(
        DateTime.addDuration(now, Duration.millis(CONSENT_GRANT_TTL_MS)),
      );
      const approvedGrant = yield* store.upsertConsentGrant({
        consentId: input.consentId,
        destination,
        providerLabel,
        memoryIds,
        approved: true,
        singleUse: true,
        expiresAt,
      });

      return {
        consentId: input.consentId,
        approved: true,
        includeMemories: true,
        approvedConsentId: decodeTrimmedNonEmpty(approvedGrant.consentId),
      } satisfies MemoryHubResolveConsentResult;
    });

  const enforceTurnOutbound: OutboundConsentGateShape["enforceTurnOutbound"] = (input) =>
    Effect.gen(function* () {
      const settings = yield* store.getConsentSettings();
      if (settings.policy === "never_send_memories") {
        return {
          status: "stripped",
          allowedMemoryIds: [],
        } satisfies OutboundTurnEnforcementResult;
      }

      const memoryIds = input.selectedItems.map((item) => item.id);
      if (memoryIds.length === 0) {
        return {
          status: "allowed",
          allowedMemoryIds: [],
        } satisfies OutboundTurnEnforcementResult;
      }

      if (isProviderTrusted(settings, input.destination, input.providerLabel)) {
        return {
          status: "allowed",
          allowedMemoryIds: memoryIds,
        } satisfies OutboundTurnEnforcementResult;
      }

      if (!input.approvedConsentId || input.approvedConsentId.trim().length === 0) {
        return yield* new MemoryHubError({
          code: "consent_required",
          message: `Outbound memory consent is required before sending personal memories to ${input.providerLabel}.`,
        });
      }

      const grant = yield* store.getConsentGrant(input.approvedConsentId);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (grant === null) {
        return yield* new MemoryHubError({
          code: "consent_invalid",
          message: "Outbound memory consent grant was not found.",
        });
      }
      if (!grant.approved) {
        return yield* new MemoryHubError({
          code: "consent_not_approved",
          message: "Outbound memory consent grant has not been approved.",
        });
      }
      if (grant.consumedAt !== null) {
        return yield* new MemoryHubError({
          code: "consent_already_consumed",
          message: "Outbound memory consent grant has already been used.",
        });
      }
      if (Date.parse(grant.expiresAt) <= nowMs) {
        return yield* new MemoryHubError({
          code: "consent_expired",
          message: "Outbound memory consent grant has expired.",
        });
      }
      const normalizedGrantLabel = grant.providerLabel.trim().toLowerCase();
      const acceptedLabels = new Set(
        [input.providerLabel, ...(input.alternateProviderLabels ?? [])]
          .map((label) => label.trim().toLowerCase())
          .filter((label) => label.length > 0),
      );
      if (grant.destination !== input.destination || !acceptedLabels.has(normalizedGrantLabel)) {
        return yield* new MemoryHubError({
          code: "consent_target_mismatch",
          message:
            "Outbound memory consent grant does not match the target provider or destination.",
        });
      }

      const grantedIds = new Set(grant.memoryIds);
      if (grantedIds.size === 0) {
        const consumed = yield* store.consumeConsentGrant(grant.consentId);
        if (!consumed) {
          return yield* new MemoryHubError({
            code: "consent_already_consumed",
            message: "Outbound memory consent grant could not be consumed.",
          });
        }
        return {
          status: "stripped",
          allowedMemoryIds: [],
        } satisfies OutboundTurnEnforcementResult;
      }

      const allBound = memoryIds.every((id) => grantedIds.has(id));
      if (!allBound) {
        return yield* new MemoryHubError({
          code: "consent_scope_mismatch",
          message: "Outbound memory consent grant does not authorize all selected memories.",
        });
      }

      const consumed = yield* store.consumeConsentGrant(grant.consentId);
      if (!consumed) {
        return yield* new MemoryHubError({
          code: "consent_already_consumed",
          message: "Outbound memory consent grant could not be consumed.",
        });
      }

      return {
        status: "allowed",
        allowedMemoryIds: memoryIds,
      } satisfies OutboundTurnEnforcementResult;
    });

  return {
    getPolicy,
    setPolicy,
    checkOutboundPrompt,
    resolveConsent,
    enforceTurnOutbound,
  } satisfies OutboundConsentGateShape;
});

export interface EvaluateSwarmOutboundConsentInput {
  readonly prompt: string;
  readonly agents: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>;
  readonly contextPolicy: "isolated" | "tools_research";
  readonly selectedItems: ReadonlyArray<MemoryItem>;
  readonly formattedContext: string | null;
  readonly settings?: Pick<ServerSettings, "providerInstances" | "inferenceServers"> | undefined;
  readonly approvedConsentId?: string | undefined;
}

export type EvaluateSwarmOutboundConsentOutcome =
  | { readonly status: "allowed"; readonly memoryContextBlock?: string | undefined }
  | { readonly status: "stripped" }
  | { readonly status: "needs_consent"; readonly request: MemoryOutboundConsentRequest };

export const evaluateSwarmOutboundConsent = (
  consentGate: OutboundConsentGateShape,
  input: EvaluateSwarmOutboundConsentInput,
): Effect.Effect<EvaluateSwarmOutboundConsentOutcome, MemoryHubError> =>
  Effect.gen(function* () {
    if (input.selectedItems.length === 0) {
      return { status: "allowed" } satisfies EvaluateSwarmOutboundConsentOutcome;
    }

    const targets = input.agents.map((slot) =>
      classifyProviderOutboundTarget({
        modelSelection: { instanceId: slot.instanceId, model: slot.model },
        ...(input.settings !== undefined ? { settings: input.settings } : {}),
        ...(input.contextPolicy === "tools_research" ? { forceWebSearch: true } : {}),
      }),
    );

    const distinctOutbound: OutboundProviderClassification[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      if (!target.isOutbound) continue;
      const key = `${target.destination}\0${target.providerLabel.trim().toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        distinctOutbound.push(target);
      }
    }

    if (distinctOutbound.length === 0) {
      return {
        status: "allowed",
        ...(input.formattedContext !== null ? { memoryContextBlock: input.formattedContext } : {}),
      } satisfies EvaluateSwarmOutboundConsentOutcome;
    }

    const policyState = yield* consentGate.getPolicy();
    if (policyState.policy === "never_send_memories") {
      return { status: "stripped" } satisfies EvaluateSwarmOutboundConsentOutcome;
    }

    const untrustedTargets = distinctOutbound.filter(
      (target) => !isProviderTrusted(policyState, target.destination, target.providerLabel),
    );
    if (untrustedTargets.length === 0) {
      return {
        status: "allowed",
        ...(input.formattedContext !== null ? { memoryContextBlock: input.formattedContext } : {}),
      } satisfies EvaluateSwarmOutboundConsentOutcome;
    }

    const combinedDestination: MemoryOutboundDestination = untrustedTargets.some(
      (target) => target.destination === "web_search",
    )
      ? "web_search"
      : "cloud_provider";
    const sortedLabels = [
      ...new Set(untrustedTargets.map((target) => target.providerLabel.trim()).filter(Boolean)),
    ].toSorted((a, b) => a.localeCompare(b));
    const combinedProviderLabel = sortedLabels.join(", ");

    if (!input.approvedConsentId) {
      const promptCheck = yield* consentGate.checkOutboundPrompt({
        prompt: input.prompt,
        destination: combinedDestination,
        providerLabel: combinedProviderLabel,
        selectedItems: input.selectedItems,
      });
      if (promptCheck.status === "stripped") {
        return { status: "stripped" } satisfies EvaluateSwarmOutboundConsentOutcome;
      }
      if (promptCheck.status === "needs_consent" && promptCheck.consentRequest) {
        return {
          status: "needs_consent",
          request: promptCheck.consentRequest,
        } satisfies EvaluateSwarmOutboundConsentOutcome;
      }
      return {
        status: "allowed",
        ...(input.formattedContext !== null ? { memoryContextBlock: input.formattedContext } : {}),
      } satisfies EvaluateSwarmOutboundConsentOutcome;
    }

    const enforced = yield* consentGate.enforceTurnOutbound({
      destination: combinedDestination,
      providerLabel: combinedProviderLabel,
      selectedItems: input.selectedItems,
      approvedConsentId: input.approvedConsentId,
    });
    if (enforced.status === "stripped") {
      return { status: "stripped" } satisfies EvaluateSwarmOutboundConsentOutcome;
    }
    return {
      status: "allowed",
      ...(input.formattedContext !== null ? { memoryContextBlock: input.formattedContext } : {}),
    } satisfies EvaluateSwarmOutboundConsentOutcome;
  });

export const layer = Layer.effect(OutboundConsentGate, makeOutboundConsentGate);
