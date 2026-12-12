import type { EnvironmentId } from "@t3tools/contracts";

export function selectNoProjectsReadinessEnvironmentId(input: {
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId | null {
  if (
    input.activeEnvironmentId !== null &&
    input.connectedEnvironmentIds.includes(input.activeEnvironmentId)
  ) {
    return input.activeEnvironmentId;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.connectedEnvironmentIds.includes(input.primaryEnvironmentId)
  ) {
    return input.primaryEnvironmentId;
  }
  return input.connectedEnvironmentIds[0] ?? null;
}

export function getNoProjectsProviderSearch(environmentId: EnvironmentId): {
  readonly machine: EnvironmentId;
} {
  return { machine: environmentId };
}

export type NoProjectsHeroState = "loading" | "connection" | "provider" | "project";

export type NoProjectsHeroAction =
  | {
      readonly kind: "link";
      readonly label: string;
      readonly to: "/settings/connections" | "/settings/providers";
    }
  | {
      readonly kind: "command";
      readonly label: string;
    };

export interface NoProjectsHeroPresentation {
  readonly state: NoProjectsHeroState;
  readonly title: string;
  readonly description: string;
  readonly primaryAction: NoProjectsHeroAction | null;
  readonly showScratchAction: boolean;
}

export function getNoProjectsHeroPresentation(input: {
  readonly environmentsReady: boolean;
  readonly connectedEnvironmentCount: number;
  readonly providerSnapshotReady: boolean;
  readonly hasReadyProvider: boolean;
  readonly canStartScratch: boolean;
}): NoProjectsHeroPresentation {
  if (
    !input.environmentsReady ||
    (input.connectedEnvironmentCount > 0 && !input.providerSnapshotReady)
  ) {
    return {
      state: "loading",
      title: "Checking your setup",
      description: "Confirming your connection and agent readiness.",
      primaryAction: null,
      showScratchAction: false,
    };
  }

  if (input.connectedEnvironmentCount === 0) {
    return {
      state: "connection",
      title: "Connect a computer",
      description: "Connect the computer or server where your agents and projects will run.",
      primaryAction: {
        kind: "link",
        label: "Open Connections",
        to: "/settings/connections",
      },
      showScratchAction: false,
    };
  }

  if (!input.hasReadyProvider) {
    return {
      state: "provider",
      title: "Finish setting up a provider",
      description: "Choose a provider and complete its sign-in before starting work.",
      primaryAction: {
        kind: "link",
        label: "Open Providers",
        to: "/settings/providers",
      },
      showScratchAction: false,
    };
  }

  return {
    state: "project",
    title: "What should we work on?",
    description: input.canStartScratch
      ? "Add a project for persistent context, or start a scratch thread."
      : "Add a project to start your first thread.",
    primaryAction: { kind: "command", label: "Add project" },
    showScratchAction: input.canStartScratch,
  };
}
