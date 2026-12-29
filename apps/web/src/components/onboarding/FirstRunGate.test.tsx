// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => null,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => "/",
}));
vi.mock("../../hooks/useSettings", () => ({
  ensureClientSettingsHydrated: () => Promise.resolve(),
  useClientSettings: () => null,
  useClientSettingsHydrationStatus: () => "ready",
}));
vi.mock("../../localEnvironment", () => ({
  isLocalEnvironmentDisabled: () => true,
}));
vi.mock("../../onboarding/firstRun", () => ({
  useCompleteOnboarding: () => vi.fn(() => Promise.resolve()),
}));
vi.mock("../../state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => false,
  useProjects: () => [],
  useThreadShells: () => [],
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [], isReady: false }),
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: { projectsAtom: { _tag: "mock" } },
}));
vi.mock("../../state/server", () => ({
  primaryServerConfigAtom: { _tag: "mock" },
  primaryServerWelcomeAtom: { _tag: "mock" },
}));
vi.mock("../../state/shell", () => ({
  environmentShell: { stateValueAtom: () => ({ _tag: "mock" }) },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: { _tag: "mock" } },
}));

import { FirstRunGate } from "./FirstRunGate";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("FirstRunGate hostedStatic timeout", () => {
  it("shows the recovery screen after timeout when enabled is false and hostedStatic is true", () => {
    act(() => {
      root.render(
        <FirstRunGate enabled={false} hostedStatic={true}>
          <div data-testid="app">App</div>
        </FirstRunGate>,
      );
    });

    expect(container.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(4_000);
    });

    expect(container.textContent).toContain("Still connecting");
    expect(container.textContent).toContain("Reload");
  });
});
