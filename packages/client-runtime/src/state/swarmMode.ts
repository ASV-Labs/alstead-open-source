import {
  SWARM_WS_METHODS,
  type EnvironmentId,
  type ProviderInstanceId,
  type SwarmAgentSlot,
  type SwarmContextPolicy,
  type SwarmPattern,
  type SwarmRunRecord,
} from "@alstead/contracts";
import { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export const SWARM_PATTERN_LIMITS: Readonly<
  Record<SwarmPattern, { readonly min: number; readonly max: number }>
> = {
  review: { min: 2, max: 5 },
  compare: { min: 2, max: 10 },
};

export interface SwarmModeUiState {
  readonly activeRun: SwarmRunRecord | null;
  readonly isLaunching: boolean;
  readonly lastError: string | null;
}

export const INITIAL_SWARM_MODE_UI_STATE: SwarmModeUiState = {
  activeRun: null,
  isLaunching: false,
  lastError: null,
};

export const swarmModeUiStateAtom = Atom.family((_scopeKey: string) =>
  Atom.make<SwarmModeUiState>(INITIAL_SWARM_MODE_UI_STATE).pipe(Atom.keepAlive),
);

export function minAgentsForSwarmPattern(pattern: SwarmPattern): number {
  return SWARM_PATTERN_LIMITS[pattern].min;
}

export function maxAgentsForSwarmPattern(pattern: SwarmPattern): number {
  return SWARM_PATTERN_LIMITS[pattern].max;
}

export function canAddSwarmAgent(pattern: SwarmPattern, count: number): boolean {
  return count < maxAgentsForSwarmPattern(pattern);
}

export function canRemoveSwarmAgent(pattern: SwarmPattern, count: number): boolean {
  return count > minAgentsForSwarmPattern(pattern);
}

export function clampSwarmSlotsForPattern(
  slots: ReadonlyArray<SwarmAgentSlot>,
  pattern: SwarmPattern,
): ReadonlyArray<SwarmAgentSlot> {
  const max = maxAgentsForSwarmPattern(pattern);
  return slots.length <= max ? slots : slots.slice(0, max);
}

export function createDefaultSwarmSlots(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}): ReadonlyArray<SwarmAgentSlot> {
  return [
    {
      slotId: "slot-1",
      roleName: "Analyst",
      instructions: "Analyze the problem rigorously and cite concrete reasoning.",
      environmentId: input.environmentId,
      instanceId: input.instanceId,
      model: input.model,
    },
    {
      slotId: "slot-2",
      roleName: "Critic",
      instructions: "Stress-test assumptions, flag risks, and propose alternatives.",
      environmentId: input.environmentId,
      instanceId: input.instanceId,
      model: input.model,
    },
  ];
}

export function validateSwarmLaunchDraft(input: {
  readonly prompt: string;
  readonly pattern: SwarmPattern;
  readonly agents: ReadonlyArray<SwarmAgentSlot>;
}): string | null {
  if (input.prompt.trim().length === 0) {
    return "Enter a prompt before launching a swarm.";
  }
  const { min, max } = SWARM_PATTERN_LIMITS[input.pattern];
  if (input.agents.length < min || input.agents.length > max) {
    return `${input.pattern === "review" ? "Review" : "Compare"} swarms require between ${min} and ${max} agents.`;
  }
  for (let i = 0; i < input.agents.length; i += 1) {
    const slot = input.agents[i]!;
    if (slot.roleName.trim().length === 0) {
      return `Agent #${i + 1} needs a role name.`;
    }
    if (slot.model.trim().length === 0) {
      return `Agent "${slot.roleName}" needs a model.`;
    }
  }
  return null;
}

export function swarmContextPolicyDescription(policy: SwarmContextPolicy): {
  readonly label: string;
  readonly banner: string;
} {
  if (policy === "isolated") {
    return {
      label: "Isolated / Prompt-only",
      banner: "Prompt-only: excludes chat history, files, memory, and tools.",
    };
  }
  return {
    label: "Tool-Enabled Research",
    banner:
      "Tool-Enabled Research: grants read-only repo and research tools within project confinement (approval-required floor).",
  };
}

export function createSwarmModeEnvironment<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  return {
    run: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:run",
      tag: SWARM_WS_METHODS.swarmRun,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:cancel",
      tag: SWARM_WS_METHODS.swarmCancel,
    }),
    getRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:get-run",
      tag: SWARM_WS_METHODS.swarmGetRun,
    }),
    listSaved: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:list-saved",
      tag: SWARM_WS_METHODS.swarmListSaved,
    }),
    savePreset: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:save-preset",
      tag: SWARM_WS_METHODS.swarmSavePreset,
    }),
    deletePreset: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:swarm:delete-preset",
      tag: SWARM_WS_METHODS.swarmDeletePreset,
    }),
  };
}
