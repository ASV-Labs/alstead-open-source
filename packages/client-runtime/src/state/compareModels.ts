import {
  COMPARE_WS_METHODS,
  type CompareSessionState,
  type CompareTarget,
  type ProviderInstanceId,
} from "@alstead/contracts";
import { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export const MIN_COMPARE_TARGETS = 2;
export const MAX_COMPARE_TARGETS = 4;

export interface CompareDraftState {
  readonly compareMode: boolean;
  readonly targets: ReadonlyArray<CompareTarget>;
  readonly activeCompareId: string | null;
  readonly followUpInFlight: boolean;
}

export const INITIAL_COMPARE_DRAFT_STATE: CompareDraftState = {
  compareMode: false,
  targets: [],
  activeCompareId: null,
  followUpInFlight: false,
};

export const compareDraftStateAtom = Atom.family((_routeKey: string) =>
  Atom.make<CompareDraftState>(INITIAL_COMPARE_DRAFT_STATE).pipe(Atom.keepAlive),
);

export function compareTargetKey(target: Pick<CompareTarget, "instanceId" | "model">): string {
  return `${target.instanceId}::${target.model}`;
}

export function isCompareTargetSelected(
  targets: ReadonlyArray<CompareTarget>,
  instanceId: ProviderInstanceId,
  model: string,
): boolean {
  return targets.some((t) => t.instanceId === instanceId && t.model === model);
}

export function toggleCompareTarget(
  targets: ReadonlyArray<CompareTarget>,
  candidate: CompareTarget,
  maxTargets: number = MAX_COMPARE_TARGETS,
): ReadonlyArray<CompareTarget> {
  const exists = isCompareTargetSelected(targets, candidate.instanceId, candidate.model);
  if (exists) {
    return targets.filter(
      (t) => !(t.instanceId === candidate.instanceId && t.model === candidate.model),
    );
  }
  if (targets.length >= maxTargets) {
    return targets;
  }
  return [...targets, candidate];
}

export function canStartCompare(targets: ReadonlyArray<CompareTarget>): boolean {
  return targets.length >= MIN_COMPARE_TARGETS && targets.length <= MAX_COMPARE_TARGETS;
}

export function hasCompareStreamingResponses(
  session: CompareSessionState | null | undefined,
): boolean {
  if (!session) return false;
  return session.rounds.some((round) =>
    round.responses.some((response) => response.status === "streaming"),
  );
}

export function formatCompareLatencyBadge(latencyMs: number | undefined): string | null {
  if (latencyMs === undefined || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return null;
  }
  if (latencyMs >= 1_000) {
    return `${(latencyMs / 1_000).toFixed(1)}s`;
  }
  return `${Math.round(latencyMs)} ms`;
}

export function formatCompareTokPerSecBadge(tokensPerSecond: number | undefined): string | null {
  if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return null;
  }
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

export function formatCompareCostBadge(costUsd: number | undefined): string | null {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) {
    return null;
  }
  if (costUsd === 0) {
    return "$0.00";
  }
  if (costUsd < 0.01) {
    return `$${costUsd.toFixed(4)}`;
  }
  return `$${costUsd.toFixed(2)}`;
}

export function createCompareModelsEnvironment<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  return {
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:compare:start",
      tag: COMPARE_WS_METHODS.compareStart,
    }),
    sendFollowUp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:compare:send-follow-up",
      tag: COMPARE_WS_METHODS.compareSendFollowUp,
    }),
    selectWinner: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:compare:select-winner",
      tag: COMPARE_WS_METHODS.compareSelectWinner,
    }),
    getSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:compare:get-session",
      tag: COMPARE_WS_METHODS.compareGetSession,
    }),
  };
}
