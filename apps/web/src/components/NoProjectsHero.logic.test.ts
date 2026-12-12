import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

import {
  getNoProjectsProviderSearch,
  getNoProjectsHeroPresentation,
  selectNoProjectsReadinessEnvironmentId,
} from "./NoProjectsHero.logic";
import { validateSettingsRouteSearch } from "./settings/settingsScopeNavigation";

const localEnvironmentId = EnvironmentId.make("local-environment");
const remoteEnvironmentId = EnvironmentId.make("remote-environment");

describe("selectNoProjectsReadinessEnvironmentId", () => {
  it("uses a connected remote environment when no primary target exists", () => {
    expect(
      selectNoProjectsReadinessEnvironmentId({
        activeEnvironmentId: null,
        primaryEnvironmentId: null,
        connectedEnvironmentIds: [remoteEnvironmentId],
      }),
    ).toBe(remoteEnvironmentId);
  });

  it("prefers a connected active environment over the primary target", () => {
    expect(
      selectNoProjectsReadinessEnvironmentId({
        activeEnvironmentId: remoteEnvironmentId,
        primaryEnvironmentId: localEnvironmentId,
        connectedEnvironmentIds: [localEnvironmentId, remoteEnvironmentId],
      }),
    ).toBe(remoteEnvironmentId);
  });

  it("ignores stale active and primary targets and falls back deterministically", () => {
    expect(
      selectNoProjectsReadinessEnvironmentId({
        activeEnvironmentId: EnvironmentId.make("stale-active"),
        primaryEnvironmentId: EnvironmentId.make("stale-primary"),
        connectedEnvironmentIds: [remoteEnvironmentId, localEnvironmentId],
      }),
    ).toBe(remoteEnvironmentId);
  });
});

describe("getNoProjectsProviderSearch", () => {
  it("targets the selected remote environment through the supported settings scope", () => {
    const search = getNoProjectsProviderSearch(remoteEnvironmentId);
    expect(search).toEqual({
      machine: remoteEnvironmentId,
    });
    expect(validateSettingsRouteSearch(search)).toEqual({
      machine: remoteEnvironmentId,
    });
  });
});

describe("getNoProjectsHeroPresentation", () => {
  it("reaches the project state for a ready hosted workspace without a primary target", () => {
    const readinessEnvironmentId = selectNoProjectsReadinessEnvironmentId({
      activeEnvironmentId: null,
      primaryEnvironmentId: null,
      connectedEnvironmentIds: [remoteEnvironmentId],
    });

    expect(readinessEnvironmentId).toBe(remoteEnvironmentId);
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: true,
        connectedEnvironmentCount: 1,
        providerSnapshotReady: readinessEnvironmentId === remoteEnvironmentId,
        hasReadyProvider: true,
        canStartScratch: true,
      }),
    ).toMatchObject({
      state: "project",
      primaryAction: { kind: "command", label: "Add project" },
      showScratchAction: true,
    });
  });

  it("keeps setup actions hidden while workspace readiness is still loading", () => {
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: false,
        connectedEnvironmentCount: 0,
        providerSnapshotReady: false,
        hasReadyProvider: false,
        canStartScratch: false,
      }),
    ).toMatchObject({
      state: "loading",
      title: "Checking your setup",
      primaryAction: null,
      showScratchAction: false,
    });
  });

  it("directs users without a connected environment to Connections", () => {
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: true,
        connectedEnvironmentCount: 0,
        providerSnapshotReady: false,
        hasReadyProvider: false,
        canStartScratch: false,
      }),
    ).toMatchObject({
      state: "connection",
      title: "Connect a computer",
      primaryAction: {
        kind: "link",
        label: "Open Connections",
        to: "/settings/connections",
      },
      showScratchAction: false,
    });
  });

  it("directs connected users without a ready agent to Providers", () => {
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: true,
        connectedEnvironmentCount: 1,
        providerSnapshotReady: true,
        hasReadyProvider: false,
        canStartScratch: true,
      }),
    ).toMatchObject({
      state: "provider",
      title: "Finish setting up a provider",
      primaryAction: {
        kind: "link",
        label: "Open Providers",
        to: "/settings/providers",
      },
      showScratchAction: false,
    });
  });

  it("offers project and scratch starts only when the workspace is ready", () => {
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: true,
        connectedEnvironmentCount: 1,
        providerSnapshotReady: true,
        hasReadyProvider: true,
        canStartScratch: true,
      }),
    ).toMatchObject({
      state: "project",
      title: "What should we work on?",
      primaryAction: { kind: "command", label: "Add project" },
      showScratchAction: true,
    });
  });

  it("waits for the provider snapshot before claiming setup is required", () => {
    expect(
      getNoProjectsHeroPresentation({
        environmentsReady: true,
        connectedEnvironmentCount: 1,
        providerSnapshotReady: false,
        hasReadyProvider: false,
        canStartScratch: true,
      }),
    ).toMatchObject({
      state: "loading",
      primaryAction: null,
      showScratchAction: false,
    });
  });
});
