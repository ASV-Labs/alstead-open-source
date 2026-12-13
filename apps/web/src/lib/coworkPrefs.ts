import {
  COWORK_WS_METHODS,
  type CoworkAccessTier,
  type GitCommitAttribution,
} from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isGuestWorktreeBranch,
  normalizeHandle,
  parseGuestBranchOwner,
} from "@t3tools/shared/agentAttribution";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

export type AgentTaggingPolicy = "all-agent-commits" | "teamwork-only" | "off";

export interface CoworkPreferences {
  readonly agentTaggingPolicy: AgentTaggingPolicy;
  readonly operatorHandle: string;
}

const STORAGE_KEY = "alstead:cowork-prefs:v1";

const DEFAULT_PREFS: CoworkPreferences = {
  agentTaggingPolicy: "all-agent-commits",
  operatorHandle: "",
};

const listeners = new Set<() => void>();
let cachedPrefs: CoworkPreferences | null = null;

function isAgentTaggingPolicy(value: unknown): value is AgentTaggingPolicy {
  return value === "all-agent-commits" || value === "teamwork-only" || value === "off";
}

function readPrefsFromStorage(): CoworkPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<CoworkPreferences>;
    const agentTaggingPolicy: AgentTaggingPolicy = isAgentTaggingPolicy(parsed.agentTaggingPolicy)
      ? parsed.agentTaggingPolicy
      : DEFAULT_PREFS.agentTaggingPolicy;
    const operatorHandle =
      typeof parsed.operatorHandle === "string"
        ? parsed.operatorHandle.trim().slice(0, 64)
        : DEFAULT_PREFS.operatorHandle;
    return { agentTaggingPolicy, operatorHandle };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function getCoworkPreferences(): CoworkPreferences {
  if (cachedPrefs === null) {
    cachedPrefs = readPrefsFromStorage();
  }
  return cachedPrefs;
}

export function updateCoworkPreferences(patch: Partial<CoworkPreferences>): CoworkPreferences {
  const current = getCoworkPreferences();
  const next: CoworkPreferences = {
    agentTaggingPolicy:
      patch.agentTaggingPolicy !== undefined && isAgentTaggingPolicy(patch.agentTaggingPolicy)
        ? patch.agentTaggingPolicy
        : current.agentTaggingPolicy,
    operatorHandle:
      patch.operatorHandle !== undefined
        ? patch.operatorHandle.trim().slice(0, 64)
        : current.operatorHandle,
  };
  cachedPrefs = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota/storage failures in restricted environments.
    }
  }
  for (const listener of listeners) {
    listener();
  }
  return next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCoworkPreferences(): CoworkPreferences {
  return useSyncExternalStore(subscribe, getCoworkPreferences, () => DEFAULT_PREFS);
}

export interface BuildCommitAttributionInput {
  readonly policy: AgentTaggingPolicy;
  readonly operatorHandle?: string | null | undefined;
  readonly branchName?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly agentDisplayName?: string | null | undefined;
  readonly accessTier?: CoworkAccessTier | null | undefined;
  readonly sessionId?: string | null | undefined;
}

function cleanOptionalText(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatNormalizedHandle(raw: string | null | undefined): string | undefined {
  const cleaned = cleanOptionalText(raw);
  if (!cleaned) return undefined;
  return `@${normalizeHandle(cleaned)}`;
}

/**
 * Deterministically builds standardized `GitCommitAttribution` metadata for a commit
 * action according to the active `AgentTaggingPolicy` and branch/thread context.
 */
export function buildCommitAttributionForThread(
  input: BuildCommitAttributionInput,
): GitCommitAttribution | undefined {
  if (input.policy === "off") {
    return undefined;
  }

  const branchName = cleanOptionalText(input.branchName);
  const isGuestBranch = branchName !== undefined && isGuestWorktreeBranch(branchName);
  if (input.policy === "teamwork-only" && !isGuestBranch) {
    return undefined;
  }

  const delegatedByHandle = isGuestBranch
    ? (parseGuestBranchOwner(branchName) ?? undefined)
    : undefined;
  const operatorHandle = formatNormalizedHandle(input.operatorHandle);
  const threadId = cleanOptionalText(input.threadId);
  const provider = cleanOptionalText(input.provider);
  const model = cleanOptionalText(input.model);
  const displayName = cleanOptionalText(input.agentDisplayName);
  const sessionId = cleanOptionalText(input.sessionId) ?? threadId;
  const accessTier: CoworkAccessTier | undefined =
    input.accessTier ?? (isGuestBranch ? "L3" : undefined);

  const agentId = threadId ? `thread:${threadId}` : "alstead-workshop";
  const ownerHandle = delegatedByHandle ?? operatorHandle;

  return {
    agents: [
      {
        agentId,
        ...(displayName ? { displayName } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(ownerHandle ? { ownerHandle } : {}),
      },
    ],
    ...(operatorHandle ? { operatorHandle } : {}),
    ...(delegatedByHandle ? { delegatedByHandle } : {}),
    ...(accessTier ? { accessTier } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export const coworkListPoliciesCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:list-policies",
  tag: COWORK_WS_METHODS.coworkListPolicies,
});

export const coworkUpsertPolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:upsert-policy",
  tag: COWORK_WS_METHODS.coworkUpsertPolicy,
});

export const coworkListGuestSessionsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:list-guest-sessions",
  tag: COWORK_WS_METHODS.coworkListGuestSessions,
});

export const coworkCreateGuestSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:create-guest-session",
  tag: COWORK_WS_METHODS.coworkCreateGuestSession,
});

export const coworkFreezeGuestSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:freeze-guest-session",
  tag: COWORK_WS_METHODS.coworkFreezeGuestSession,
});

export const coworkRevokeGuestSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:revoke-guest-session",
  tag: COWORK_WS_METHODS.coworkRevokeGuestSession,
});

export const coworkQueryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:query",
  tag: COWORK_WS_METHODS.coworkQuery,
});

export const coworkListEscalationsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:list-escalations",
  tag: COWORK_WS_METHODS.coworkListEscalations,
});

export const coworkResolveEscalationCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cowork:resolve-escalation",
  tag: COWORK_WS_METHODS.coworkResolveEscalation,
});
