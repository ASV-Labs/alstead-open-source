// @vitest-environment jsdom
import {
  DEFAULT_HALO_SETTINGS,
  type HaloStateSnapshot,
  type HaloTestScreenshotResult,
  type InferenceServerId,
  type InferenceServerSnapshot,
} from "@alstead/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../env", () => ({
  isElectron: false,
}));

vi.mock("../WorkspaceBackButton", () => ({
  WorkspaceBackButton: () => <button type="button">Back</button>,
}));

vi.mock("../WorkspaceBreadcrumb", () => ({
  WorkspaceBreadcrumb: ({
    children,
    ariaLabel,
  }: {
    children?: React.ReactNode;
    ariaLabel?: string;
  }) => <nav aria-label={ariaLabel}>{children}</nav>,
  WorkspaceBreadcrumbItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children?: React.ReactNode }) => (
    <header>{children}</header>
  ),
}));

vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

import { DEFAULT_HALO_STATE, type HaloController } from "../../hooks/useHalo";
import type { HaloGrounderTestLocateResult } from "./HaloGrounderCard";
import { HaloWorkspace } from "./HaloWorkspace";

function makeSnapshot(overrides: Partial<HaloStateSnapshot> = {}): HaloStateSnapshot {
  return {
    ...DEFAULT_HALO_STATE,
    supported: true,
    platform: "darwin",
    helperAvailable: true,
    helperPath: "/Applications/Alstead.app/Contents/Resources/halo-helper",
    focusHelperReady: true,
    backgroundHelperReady: true,
    permissions: {
      accessibility: true,
      screenRecording: true,
      inputMonitoring: false,
      fullDiskAccess: false,
      checkedAt: "2026-12-19T03:00:00.000Z",
    },
    settings: { ...DEFAULT_HALO_SETTINGS },
    ...overrides,
  };
}

function makeController(
  stateOverrides: Partial<HaloStateSnapshot> = {},
  controllerOverrides: Partial<HaloController> = {},
): HaloController {
  const snapshot = makeSnapshot(stateOverrides);
  return {
    state: snapshot,
    connected: true,
    hydrated: true,
    busyAction: null,
    error: null,
    clearError: vi.fn(),
    setArmed: vi.fn(async () => snapshot),
    kill: vi.fn(async () => ({ cancelledRequests: 0, deniedApprovals: 0, state: snapshot })),
    updateSettings: vi.fn(async () => snapshot),
    checkPermissions: vi.fn(async () => snapshot),
    requestPermission: vi.fn(async () => snapshot),
    restartHelpers: vi.fn(async () => snapshot),
    resolveApproval: vi.fn(async () => snapshot),
    revokeGrant: vi.fn(async () => snapshot),
    clearAnnotations: vi.fn(async () => snapshot),
    testScreenshot: vi.fn(async () => null),
    testLocate: vi.fn(async () => null),
    runLocalProcedure: vi.fn(async () => ({
      ok: true,
      summary: "Opened Calculator",
      ms: 42,
      engine: "local" as const,
    })),
    saveWorkflow: vi.fn(async () => snapshot),
    deleteWorkflow: vi.fn(async () => snapshot),
    openPermissionSettings: vi.fn(async () => undefined),
    ...controllerOverrides,
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((el) =>
    el.textContent?.includes(text),
  );
  if (!button) {
    throw new Error(`Could not find button containing "${text}"`);
  }
  return button;
}

describe("HaloWorkspace", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders disarmed state, enforces permission preflight, and arms HALO once granted", async () => {
    const blockedController = makeController({
      armed: false,
      status: "disarmed",
      permissions: {
        accessibility: true,
        screenRecording: false,
        inputMonitoring: false,
        fullDiskAccess: false,
        checkedAt: "2026-12-19T03:10:00.000Z",
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={blockedController} />);
    });

    expect(container.textContent).toContain("HALO");
    expect(container.textContent).not.toContain("High Altitude Low Opening");
    expect(container.textContent).toContain("Disarmed");
    expect(container.textContent).toContain("Accessibility");
    expect(container.textContent).toContain("Screen Recording");
    expect(container.textContent).toContain("Input Monitoring");
    expect(container.textContent).toContain("Focus: Ready");
    expect(container.textContent).toContain("Background: Ready");

    const blockedArmButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-arm-button"]',
    );
    expect(blockedArmButton?.disabled).toBe(true);

    const controller = makeController({
      armed: false,
      status: "disarmed",
      permissions: {
        accessibility: true,
        screenRecording: true,
        inputMonitoring: false,
        fullDiskAccess: false,
        checkedAt: "2026-12-19T03:10:00.000Z",
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const armButton = container.querySelector<HTMLButtonElement>('[data-testid="halo-arm-button"]');
    expect(armButton?.textContent).toContain("Arm HALO");
    expect(armButton?.disabled).toBe(false);

    await act(async () => {
      armButton?.click();
    });
    expect(controller.setArmed).toHaveBeenCalledWith(true);

    await act(async () => {
      findButton(container, "Check Permissions").click();
      findButton(container, "Restart Helpers").click();
    });
    expect(controller.checkPermissions).toHaveBeenCalledTimes(1);
    expect(controller.restartHelpers).toHaveBeenCalledTimes(1);
  });

  it("renders armed state, focus lease, active grants, and triggers emergency stop", async () => {
    const now = Date.now();
    const controller = makeController({
      armed: true,
      status: "acting",
      actionCount: 7,
      lease: {
        holder: "thread-alpha",
        app: "Safari",
        since: now - 12_000,
        inFlight: 1,
      },
      activeGrants: [
        {
          key: "Safari:click",
          app: "Safari",
          actionClass: "click",
          createdAt: now - 5_000,
          expiresAt: now + 120_000,
        },
      ],
      recentEvents: [
        {
          id: 1,
          ts: "2026-12-19T03:20:01.000Z",
          event: "halo.click",
          kind: "click",
          verdict: "allow",
          reason: "grant_match",
          ms: 42,
        },
      ],
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    expect(container.textContent).toContain("Acting");
    expect(container.textContent).toContain("Disarm HALO");
    expect(container.textContent).toContain("thread-alpha");
    expect(container.textContent).toContain("7 actions");
    expect(container.textContent).toContain("Safari");
    expect(container.textContent).toContain("halo.click");
    expect(container.textContent).toContain("42 ms");
    expect(container.textContent).toContain("Zero PII");

    const stopButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-emergency-stop-button"]',
    );
    await act(async () => {
      stopButton?.click();
    });
    expect(controller.kill).toHaveBeenCalledWith({
      disarm: true,
      reason: "ui_emergency_stop",
    });

    await act(async () => {
      findButton(container, "Revoke All").click();
    });
    expect(controller.revokeGrant).toHaveBeenCalledWith("all");
  });

  it("renders pending approvals and dispatches Allow Once, Allow in App, and Deny", async () => {
    const now = Date.now();
    const controller = makeController({
      armed: true,
      status: "awaiting_approval",
      pendingApprovals: [
        {
          id: "apr-1",
          threadId: "thread-1",
          toolName: "halo_click",
          actionKind: "click",
          summary: "Click 'Submit Order' in Safari",
          reason: "Button label matches consequential commerce pattern",
          guardCode: "CONFIRM_CONSEQUENTIAL",
          app: "Safari",
          targetLabel: "Submit Order",
          targetRole: "AXButton",
          targetPoint: { x: 640, y: 420 },
          grantable: { app: "Safari", actionClass: "click" },
          createdAt: now - 1000,
          expiresAt: now + 30_000,
        },
      ],
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const banner = container.querySelector('[data-testid="halo-pending-approvals"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Approval Required (1)");
    expect(banner?.textContent).toContain("CONFIRM_CONSEQUENTIAL");
    expect(banner?.textContent).toContain("Click 'Submit Order' in Safari");
    expect(banner?.textContent).toContain("AXButton — Submit Order");

    await act(async () => {
      findButton(container, "Allow Once").click();
    });
    expect(controller.resolveApproval).toHaveBeenCalledWith({
      id: "apr-1",
      decision: "allow",
      grantForConversation: false,
    });

    await act(async () => {
      findButton(container, "Allow in Safari").click();
    });
    expect(controller.resolveApproval).toHaveBeenCalledWith({
      id: "apr-1",
      decision: "allow",
      grantForConversation: true,
    });

    await act(async () => {
      findButton(container, "Deny").click();
    });
    expect(controller.resolveApproval).toHaveBeenCalledWith({
      id: "apr-1",
      decision: "deny",
    });
  });

  it("captures a test screenshot frame and displays resolution and latency", async () => {
    const mockFrame: HaloTestScreenshotResult = {
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      width: 1440,
      height: 900,
      displayId: 1,
      scale: 2,
      ms: 68,
    };
    const controller = makeController(
      {},
      {
        testScreenshot: vi.fn(async () => mockFrame),
      },
    );

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    await act(async () => {
      findButton(container, "Capture Test Frame").click();
    });

    expect(controller.testScreenshot).toHaveBeenCalledWith({
      quick: true,
      ruler: false,
    });
    const img = container.querySelector<HTMLImageElement>("img");
    expect(img?.getAttribute("src")).toBe(mockFrame.dataUrl);
    expect(container.textContent).toContain("1440 × 900 px");
    expect(container.textContent).toContain("68 ms");
  });

  it("toggles execution settings and adds/removes custom hands-off apps", async () => {
    const controller = makeController({
      settings: {
        ...DEFAULT_HALO_SETTINGS,
        customHandsOffApps: ["1Password"],
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const rulerSwitch = container.querySelector<HTMLElement>("#halo-setting-coordinateRuler");
    expect(rulerSwitch).not.toBeNull();

    await act(async () => {
      rulerSwitch?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ coordinateRuler: true });

    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove 1Password"]',
    );
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ customHandsOffApps: [] });
  });

  it("disables desktop-only Settings buttons outside Electron and targets first ungranted required permission in Electron", async () => {
    const controller = makeController({
      permissions: {
        accessibility: true,
        screenRecording: false,
        inputMonitoring: false,
        fullDiskAccess: false,
        checkedAt: "2026-12-19T03:10:00.000Z",
      },
    });

    // Outside Electron (`window.desktopBridge?.halo` absent), Settings buttons are disabled.
    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const systemSettingsBtn = findButton(container, "System Settings");
    expect(systemSettingsBtn.disabled).toBe(true);
    expect(systemSettingsBtn.getAttribute("title")).toContain("desktop app");

    // Inside Electron (`window.desktopBridge.halo` present), Settings buttons open exact panes.
    const electronController = makeController({
      permissions: {
        accessibility: true,
        screenRecording: false,
        inputMonitoring: false,
        fullDiskAccess: false,
        checkedAt: "2026-12-19T03:10:00.000Z",
      },
    });
    const originalDesktopBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: {} },
    });
    try {
      await act(async () => {
        root.render(<HaloWorkspace controller={electronController} />);
      });

      const enabledSystemSettingsBtn = findButton(container, "System Settings");
      expect(enabledSystemSettingsBtn.disabled).toBe(false);
      await act(async () => {
        enabledSystemSettingsBtn.click();
      });
      expect(electronController.openPermissionSettings).toHaveBeenCalledWith("screen-recording");

      // Input Monitoring row exposes a direct Settings button targeting "input-monitoring".
      const rowSettingsButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>("li button"),
      ).filter((button) => button.textContent?.trim() === "Settings");
      expect(rowSettingsButtons).toHaveLength(2);
      await act(async () => {
        rowSettingsButtons[1]?.click();
      });
      expect(electronController.openPermissionSettings).toHaveBeenCalledWith("input-monitoring");
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: originalDesktopBridge,
      });
    }
  });

  it("lets users switch voice engine, studio voice preset, and speed from /halo", async () => {
    const controller = makeController();
    const onOpenVoiceSettings = vi.fn();

    await act(async () => {
      root.render(
        <HaloWorkspace
          controller={controller}
          onOpenVoiceSettings={onOpenVoiceSettings}
          listeningModel={{ name: "Parakeet Unified English 0.6B", installed: true }}
        />,
      );
    });

    expect(container.textContent).toContain("Voice Output & Listening Model");
    expect(container.textContent).toContain("Parakeet Unified English 0.6B · Ready");

    const bellaRadio = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    ).find((button) => button.textContent?.includes("Bella"));
    expect(bellaRadio).toBeDefined();
    await act(async () => {
      bellaRadio!.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ voiceId: "af_bella" });

    const speedBtn = findButton(container, "1.15×");
    await act(async () => {
      speedBtn.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ voiceSpeed: 1.15 });

    const systemEngineRadio = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    ).find((button) => button.textContent?.includes("macOS System Voice"));
    expect(systemEngineRadio).toBeDefined();
    await act(async () => {
      systemEngineRadio!.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ voiceEngine: "system" });

    const changeModelBtn = findButton(container, "Change Model");
    await act(async () => {
      changeModelBtn.click();
    });
    expect(onOpenVoiceSettings).toHaveBeenCalledTimes(1);
  });

  it("renders privacy/voice shields and manages Saved Voice Workflows", async () => {
    const controller = makeController({
      armed: true,
      status: "armed",
      workflows: [
        {
          id: "wf_1",
          name: "Morning Triage",
          prompt: "Open Mail and summarize unread messages.",
          runCount: 3,
          createdAt: "2026-12-20T05:00:00.000Z",
          lastRunAt: "2026-12-20T05:30:00.000Z",
        },
      ],
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const incognitoSwitch = container.querySelector<HTMLElement>("#halo-setting-incognitoShield");
    expect(incognitoSwitch).not.toBeNull();
    await act(async () => {
      incognitoSwitch?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ incognitoShield: false });

    const workflowsSection = container.querySelector('[data-testid="halo-workflows-section"]');
    expect(workflowsSection?.textContent).toContain("Morning Triage");
    expect(workflowsSection?.textContent).toContain("3 runs");

    const deleteBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete workflow Morning Triage"]',
    );
    expect(deleteBtn).not.toBeNull();
    await act(async () => {
      deleteBtn?.click();
    });
    expect(controller.deleteWorkflow).toHaveBeenCalledWith({ id: "wf_1" });
  });

  it("renders Decision Model & Autonomy controls and switches approval mode", async () => {
    const controller = makeController({
      armed: false,
      status: "disarmed",
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const section = container.querySelector('[data-testid="halo-autonomy-section"]');
    expect(section?.textContent).toContain("Decision Model & Autonomy");
    expect(section?.textContent).toContain("Hands-Free (Auto-Approve)");
    expect(section?.textContent).toContain("Balanced");
    expect(section?.textContent).toContain("Strict (Fail-Closed)");
    expect(container.textContent).toContain("⌘ Shift Esc");
    expect(container.textContent).not.toContain("⌘⇧.");

    const balancedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-approval-mode-balanced"]',
    );
    expect(balancedBtn).not.toBeNull();
    await act(async () => {
      balancedBtn!.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ approvalMode: "balanced" });

    const strictBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-approval-mode-strict"]',
    );
    expect(strictBtn).not.toBeNull();
    await act(async () => {
      strictBtn!.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ approvalMode: "strict" });
  });

  it("renders NOCA anti-drift toggle, live budget readout, and action budget / circuit breaker presets", async () => {
    const controller = makeController({
      armed: false,
      status: "disarmed",
      budget: {
        sessionActions: 12,
        maxActionsPerSession: 80,
        consecutiveErrors: 5,
        maxConsecutiveErrors: 5,
        breakerTripped: true,
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const budgetBadge = container.querySelector('[data-testid="halo-budget-badge"]');
    expect(budgetBadge?.textContent).toContain("Breaker tripped (12/80)");

    const obsSwitch = container.querySelector<HTMLElement>("#halo-setting-observationBoundActions");
    expect(obsSwitch).not.toBeNull();
    await act(async () => {
      obsSwitch?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ observationBoundActions: false });

    await act(async () => {
      findButton(container, "150 actions").click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ maxActionsPerSession: 150 });

    await act(async () => {
      findButton(container, "3 errors").click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ maxConsecutiveErrors: 3 });
  });

  it("renders Visual Grounder live status, warnings/errors, mode/profile selectors, and tuning controls", async () => {
    const controller = makeController({
      grounder: {
        mode: "hybrid",
        available: true,
        resolvedServerId: "ollama-local",
        resolvedServerName: "Local Ollama",
        resolvedModel: "ui-tars-7b:q4",
        resolvedProfile: "ui-tars",
        memoryWarning: "Loading ui-tars-7b alongside qwen3-coder may trigger swapping.",
        lastStrategy: "visual_refined",
        lastLatencyMs: 248.4,
        lastError: "Timed out waiting for crop refinement on previous attempt.",
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    const section = container.querySelector<HTMLElement>('[data-testid="halo-grounder-section"]');
    expect(section).not.toBeNull();
    expect(
      section?.querySelector('[data-testid="halo-grounder-availability-badge"]')?.textContent,
    ).toBe("Ready");
    expect(section?.querySelector('[data-testid="halo-grounder-last-strategy"]')?.textContent).toBe(
      "Last: Visual Refined",
    );
    expect(section?.querySelector('[data-testid="halo-grounder-last-latency"]')?.textContent).toBe(
      "248 ms",
    );

    const summary = section?.querySelector('[data-testid="halo-grounder-status-summary"]');
    expect(summary?.textContent).toContain("Local Ollama");
    expect(summary?.textContent).toContain("ui-tars-7b:q4");
    expect(summary?.textContent).toContain("UI-TARS");
    expect(summary?.textContent).toContain("Visual Refined · 248 ms");

    expect(
      section?.querySelector('[data-testid="halo-grounder-memory-warning"]')?.textContent,
    ).toContain("may trigger swapping");
    expect(
      section?.querySelector('[data-testid="halo-grounder-error-banner"]')?.textContent,
    ).toContain("Timed out waiting for crop refinement");

    // Mode selector updates grounderMode
    const modeGroup = section?.querySelector<HTMLElement>('[aria-label="Grounding Mode"]');
    expect(modeGroup).not.toBeNull();
    await act(async () => {
      findButton(modeGroup!, "Visual Only").click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderMode: "visual_only" });

    // Profile selector updates grounderProfile
    const profileGroup = section?.querySelector<HTMLElement>('[aria-label="Coordinate Profile"]');
    expect(profileGroup).not.toBeNull();
    await act(async () => {
      findButton(profileGroup!, "Qwen-VL").click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderProfile: "qwen-vl" });

    // Max image edge presets update grounderMaxImageEdge
    const edgeGroup = section?.querySelector<HTMLElement>('[aria-label="Grounder Max Image Edge"]');
    expect(edgeGroup).not.toBeNull();
    await act(async () => {
      findButton(edgeGroup!, "1600 px").click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderMaxImageEdge: 1600 });

    // Refine crop switch toggles grounderRefineCrop
    const refineSwitch = section?.querySelector<HTMLElement>("#halo-setting-grounderRefineCrop");
    expect(refineSwitch).not.toBeNull();
    await act(async () => {
      refineSwitch?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderRefineCrop: false });
  });

  it("populates Visual Grounder server and model pickers from InferenceServerSnapshot[] with vision badges", async () => {
    const inferenceServers: ReadonlyArray<InferenceServerSnapshot> = [
      {
        id: "ollama-local" as InferenceServerId,
        displayName: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        enabled: true,
        status: "ready",
        checkedAt: "2026-12-22T12:00:00.000Z",
        models: [
          {
            id: "llama3.1:8b",
            capabilities: { image: { supported: false, source: "reported" } },
          },
          {
            id: "qwen2.5-vl:7b",
            capabilities: { image: { supported: true, source: "reported" } },
          },
          {
            id: "ui-tars-1.5-7b",
            capabilities: { image: { supported: true, source: "checked" } },
          },
        ],
      },
      {
        id: "mlx-sidecar" as InferenceServerId,
        displayName: "MLX Sidecar",
        baseUrl: "http://127.0.0.1:8080/v1",
        enabled: true,
        status: "ready",
        checkedAt: "2026-12-22T12:00:00.000Z",
        models: [
          {
            id: "qwen3-vl-8b-instruct",
          },
        ],
      },
    ];

    const controller = makeController({
      settings: {
        ...DEFAULT_HALO_SETTINGS,
        grounderServerId: null,
        grounderModel: null,
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} inferenceServers={inferenceServers} />);
    });

    const serverTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-grounder-server-select"]',
    );
    expect(serverTrigger?.textContent).toContain("Auto-select best local server");

    // Open server picker and choose MLX Sidecar
    await act(async () => {
      serverTrigger?.click();
    });
    const mlxOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes("MLX Sidecar"));
    expect(mlxOption).toBeDefined();
    expect(mlxOption?.textContent).toContain("1 vision");
    await act(async () => {
      mlxOption?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderServerId: "mlx-sidecar" });

    // Open model picker and verify vision-capable markers + selection
    const modelTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-grounder-model-select"]',
    );
    expect(modelTrigger?.textContent).toContain("Auto-select best local model");
    await act(async () => {
      modelTrigger?.click();
    });

    const modelOptions = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'));
    const uiTarsOption = modelOptions.find((el) => el.textContent?.includes("ui-tars-1.5-7b"));
    const qwenOption = modelOptions.find((el) => el.textContent?.includes("qwen2.5-vl:7b"));
    const textOnlyOption = modelOptions.find((el) => el.textContent?.includes("llama3.1:8b"));

    expect(uiTarsOption?.textContent).toContain("Grounder · Vision");
    expect(qwenOption?.textContent).toContain("Vision");
    expect(textOnlyOption?.textContent).toContain("Text-only");

    await act(async () => {
      uiTarsOption?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderModel: "ui-tars-1.5-7b" });
  });

  it("wires controller.testLocate into Visual Grounder Test Locate and supports setOfMark/interactiveAxOnly toggles", async () => {
    const locateResult: HaloGrounderTestLocateResult = {
      found: true,
      point: { x: 642, y: 318 },
      strategy: "visual_grounder",
      confidence: 0.94,
      latencyMs: 185,
    };
    const controller = makeController(
      {},
      {
        testLocate: vi.fn(async () => locateResult),
      },
    );

    // Default wiring: HaloWorkspace passes controller.testLocate straight into HaloGrounderCard
    await act(async () => {
      root.render(<HaloWorkspace controller={controller} />);
    });

    // Verify Set-of-Mark, Compact Screenshots, Interactive-only AX, and Spoken Micro-Feedback switches toggle updateSettings
    const somSwitch = container.querySelector<HTMLElement>("#halo-setting-setOfMark");
    const compactSwitch = container.querySelector<HTMLElement>("#halo-setting-compactScreenshots");
    const axSwitch = container.querySelector<HTMLElement>("#halo-setting-interactiveAxOnly");
    const microFeedbackSwitch = container.querySelector<HTMLElement>(
      "#halo-setting-spokenMicroFeedback",
    );
    expect(somSwitch).not.toBeNull();
    expect(compactSwitch).not.toBeNull();
    expect(axSwitch).not.toBeNull();
    expect(microFeedbackSwitch).not.toBeNull();
    await act(async () => {
      somSwitch?.click();
      compactSwitch?.click();
      axSwitch?.click();
      microFeedbackSwitch?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ setOfMark: false });
    expect(controller.updateSettings).toHaveBeenCalledWith({ compactScreenshots: false });
    expect(controller.updateSettings).toHaveBeenCalledWith({ interactiveAxOnly: false });
    expect(controller.updateSettings).toHaveBeenCalledWith({ spokenMicroFeedback: true });

    const wiredInput = container.querySelector<HTMLInputElement>(
      '[data-testid="halo-grounder-test-locate-input"]',
    );
    const wiredBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="halo-grounder-test-locate-button"]',
    );
    expect(wiredInput?.disabled).toBe(false);
    expect(wiredBtn?.disabled).toBe(true);

    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeValueSetter?.call(wiredInput, "blue Reply button");
      wiredInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(wiredBtn?.disabled).toBe(false);

    await act(async () => {
      wiredBtn?.click();
    });
    expect(controller.testLocate).toHaveBeenCalledWith("blue Reply button");

    const resultBox = container.querySelector('[data-testid="halo-grounder-test-locate-result"]');
    expect(resultBox?.textContent).toContain("Found");
    expect(resultBox?.textContent).toContain("(642, 318)");
    expect(resultBox?.textContent).toContain("Visual Grounder");
    expect(resultBox?.textContent).toContain("94% conf");
    expect(resultBox?.textContent).toContain("185 ms");

    // Miss + rejection feedback via explicit onTestLocate override
    const missLocate = vi.fn(async (): Promise<HaloGrounderTestLocateResult> => ({
      found: false,
      message: "No matching control in current window.",
      latencyMs: 92,
    }));
    await act(async () => {
      root.render(<HaloWorkspace controller={controller} onTestLocate={missLocate} />);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="halo-grounder-test-locate-button"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="halo-grounder-test-locate-result"]')?.textContent,
    ).toContain("Not Found");
    expect(
      container.querySelector('[data-testid="halo-grounder-test-locate-result"]')?.textContent,
    ).toContain("No matching control in current window.");

    const failingLocate = vi.fn(async () => {
      throw new Error("Grounder backend unreachable");
    });
    await act(async () => {
      root.render(<HaloWorkspace controller={controller} onTestLocate={failingLocate} />);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="halo-grounder-test-locate-button"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="halo-grounder-test-locate-result"]')?.textContent,
    ).toContain("Grounder backend unreachable");
  });

  it("resets stale grounderModel when switching servers and shows Off / AX Only / Unavailable badges", async () => {
    const inferenceServers: ReadonlyArray<InferenceServerSnapshot> = [
      {
        id: "ollama-local" as InferenceServerId,
        displayName: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        enabled: true,
        status: "ready",
        checkedAt: "2026-12-22T12:00:00.000Z",
        models: [{ id: "ui-tars-7b" }],
      },
      {
        id: "mlx-sidecar" as InferenceServerId,
        displayName: "MLX Sidecar",
        baseUrl: "http://127.0.0.1:8080/v1",
        enabled: true,
        status: "ready",
        checkedAt: "2026-12-22T12:00:00.000Z",
        models: [{ id: "qwen3-vl-8b" }],
      },
    ];

    const controller = makeController({
      settings: {
        ...DEFAULT_HALO_SETTINGS,
        grounderServerId: "ollama-local",
        grounderModel: "ui-tars-7b",
      },
      grounder: {
        mode: "hybrid",
        available: false,
        resolvedServerId: null,
        resolvedServerName: null,
        resolvedModel: null,
        resolvedProfile: "auto",
        memoryWarning: null,
        lastStrategy: null,
        lastLatencyMs: null,
        lastError: null,
      },
    });

    await act(async () => {
      root.render(<HaloWorkspace controller={controller} inferenceServers={inferenceServers} />);
    });

    expect(
      container.querySelector('[data-testid="halo-grounder-availability-badge"]')?.textContent,
    ).toBe("Unavailable");

    // Switching from ollama-local (ui-tars-7b) to mlx-sidecar (only qwen3-vl-8b) resets grounderModel to null
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="halo-grounder-server-select"]')
        ?.click();
    });
    const mlxOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes("MLX Sidecar"));
    await act(async () => {
      mlxOption?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({
      grounderServerId: "mlx-sidecar",
      grounderModel: null,
    });

    // Selecting Auto-select sends null
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="halo-grounder-server-select"]')
        ?.click();
    });
    const autoServerOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes("Auto-select best local server"));
    await act(async () => {
      autoServerOption?.click();
    });
    expect(controller.updateSettings).toHaveBeenCalledWith({ grounderServerId: null });

    // AX Only & Off badges
    const axController = makeController({
      settings: { ...DEFAULT_HALO_SETTINGS, grounderMode: "ax_only" },
      grounder: {
        mode: "ax_only",
        available: false,
        resolvedServerId: null,
        resolvedServerName: null,
        resolvedModel: null,
        resolvedProfile: "auto",
        memoryWarning: null,
        lastStrategy: "ax",
        lastLatencyMs: 14,
        lastError: null,
      },
    });
    await act(async () => {
      root.render(<HaloWorkspace controller={axController} />);
    });
    expect(
      container.querySelector('[data-testid="halo-grounder-availability-badge"]')?.textContent,
    ).toBe("AX / DOM Only");

    const offController = makeController({
      settings: { ...DEFAULT_HALO_SETTINGS, grounderMode: "off" },
      grounder: {
        mode: "off",
        available: false,
        resolvedServerId: null,
        resolvedServerName: null,
        resolvedModel: null,
        resolvedProfile: "auto",
        memoryWarning: null,
        lastStrategy: null,
        lastLatencyMs: null,
        lastError: null,
      },
    });
    await act(async () => {
      root.render(<HaloWorkspace controller={offController} />);
    });
    expect(
      container.querySelector('[data-testid="halo-grounder-availability-badge"]')?.textContent,
    ).toBe("Off");
  });
});
