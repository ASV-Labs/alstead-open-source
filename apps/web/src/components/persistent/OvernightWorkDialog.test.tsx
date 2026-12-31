// @vitest-environment jsdom
import {
  EnvironmentId,
  InferenceServerId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  type InferenceServerSnapshot,
  type OvernightLaunchInput,
  type PersistentSessionRecord,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { OvernightWorkDialog } from "./OvernightWorkDialog";

const envId = EnvironmentId.make("env-overnight-ui");
const projectId = ProjectId.make("proj-overnight-ui");
const threadId = ThreadId.make("thread-overnight-ui");

const mockServer: InferenceServerSnapshot = {
  id: InferenceServerId.make("ollama-local"),
  displayName: "Local Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  enabled: true,
  status: "ready",
  checkedAt: null,
  onThisComputer: true,
  models: [{ id: "qwen3.5:9b" }],
};

function makeRecord(overrides: Partial<OvernightLaunchInput> = {}): PersistentSessionRecord {
  const now = IsoDateTime.make("2026-12-31T02:00:00.000Z");
  return {
    session: {
      session: {
        id: "ps_overnight_ui_1",
        threadId,
        projectId,
        title: "Overnight Cleanup",
        taskKind: "development",
        timeMode: "time_boxed",
        executionPolicy: "offline",
        status: "active",
        statusReason: null,
        objective: overrides.goal ?? "Clean up unused exports",
        acceptanceCriteria: ["Pass tests"],
        steeredConstraints: [],
        config: {
          strategy: "harness",
          harnessId: "local_gateway",
          approvedEndpointUrl: "http://127.0.0.1:11434/v1",
          serverId: InferenceServerId.make("ollama-local"),
          model: "qwen3.5:9b",
          retrievalProvider: "duckduckgo_html",
          permissions: {
            allowInternetResearch: false,
            allowExternalInference: false,
            approvedInputPaths: [],
            allowWorkspaceRead: true,
            allowWorkspaceWrite: true,
          },
          verification: {
            enableArtifactVerifier: false,
            enableEvidenceVerifier: false,
            enableShellVerifier: true,
            enableRubricVerifier: false,
            requiredDeliverables: [],
          },
          budget: {
            maxRuntimeMs: 8 * 3_600_000,
            maxIterationDurationMs: 600_000,
            maxIterations: 50,
            maxIterationNoProgressStreak: 3,
            maxObjectiveStagnationStreak: 4,
            deadlineAccounting: "wall_clock",
            pauseOnLowBattery: true,
            lowBatteryPercent: 20,
            thermalProtection: true,
            operatingProfile: "overnight",
            resumeOnBoot: "prompt",
            searchCostCapMicros: 0,
            externalInferenceBudgetMicros: 0,
            maxExternalConsultations: 0,
            maxStoredSourceBytes: 65_536,
            maxPassagesPerSource: 16,
            runtimeMode: "approval-required",
          },
        },
        artifactDir: "/tmp/alstead-overnight-ui",
        startedAt: now,
        deadlineAt: now,
        pausedAt: null,
        pausedAccumulatedMs: 0,
        currentIteration: 0,
        iterationNoProgressStreak: 0,
        objectiveStagnationStreak: 0,
        escalationStage: 0,
        searchCostMicros: 0,
        externalSpendMicros: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        bestVerificationScore: null,
        lastCheckpointId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        leaseEpoch: 1,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      questions: [],
      tasks: [],
      sources: [],
      findings: [],
      iterations: [],
      verifications: [],
    },
  };
}

function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setReactSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("OvernightWorkDialog", () => {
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

  it("renders all 4 preset cards, defaults runtimeMode to approval-required, and dispatches launchOvernight with budgets & cron", async () => {
    const launchOvernight = vi.fn(async (input: OvernightLaunchInput) => makeRecord(input));
    const onLaunched = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <RegistryProvider>
          <OvernightWorkDialog
            open
            onOpenChange={onOpenChange}
            environmentId={envId}
            projectId={projectId}
            threadId={threadId}
            gitCwd="/workspace/my-repo"
            inferenceServers={[mockServer]}
            launchOvernight={launchOvernight}
            onLaunched={onLaunched}
          />
        </RegistryProvider>,
      );
    });

    // All 4 presets exist
    for (const presetId of ["code_cleanup", "bug_hunt", "feature_build", "research_report"]) {
      expect(document.body.querySelector(`[data-overnight-preset="${presetId}"]`)).not.toBeNull();
    }

    // Default approval ceiling is approval-required (no full-access option exists)
    const runtimeSelect = document.body.querySelector<HTMLSelectElement>(
      '[data-overnight-runtime-mode="true"]',
    )!;
    expect(runtimeSelect.value).toBe("approval-required");
    const optionValues = Array.from(runtimeSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["approval-required", "auto"]);

    // Switch to bug_hunt preset and fill fields
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-overnight-preset="bug_hunt"]')!.click();
    });

    await act(async () => {
      setReactInputValue(
        document.body.querySelector<HTMLTextAreaElement>('[data-overnight-goal="true"]')!,
        "Hunt and fix cache invalidation race conditions",
      );
      setReactInputValue(
        document.body.querySelector<HTMLInputElement>('[data-overnight-branch="true"]')!,
        "overnight/fix-cache-race",
      );
      setReactInputValue(
        document.body.querySelector<HTMLInputElement>('[data-overnight-verification="true"]')!,
        "pnpm --filter @alstead/server test",
      );
      setReactInputValue(
        document.body.querySelector<HTMLInputElement>('[data-overnight-max-hours="true"]')!,
        "6",
      );
      setReactInputValue(
        document.body.querySelector<HTMLInputElement>('[data-overnight-token-budget="true"]')!,
        "250000",
      );
      setReactInputValue(
        document.body.querySelector<HTMLInputElement>('[data-overnight-schedule-cron="true"]')!,
        "0 2 * * *",
      );
      setReactSelectValue(runtimeSelect, "auto");
    });

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-overnight-submit="true"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(launchOvernight).toHaveBeenCalledTimes(1);
    expect(launchOvernight).toHaveBeenCalledWith({
      projectId,
      threadId,
      preset: "bug_hunt",
      goal: "Hunt and fix cache invalidation race conditions",
      worktreeBranch: "overnight/fix-cache-race",
      verificationCommand: "pnpm --filter @alstead/server test",
      maxHours: 6,
      tokenBudget: 250000,
      scheduleCron: "0 2 * * *",
      runtimeMode: "auto",
    });
    expect(onLaunched).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("hides development branch/verification fields for research_report and surfaces launch errors", async () => {
    const launchOvernight = vi.fn(async () => {
      throw new Error("PersistentModeError: No ready local inference server is available.");
    });

    await act(async () => {
      root.render(
        <RegistryProvider>
          <OvernightWorkDialog
            open
            onOpenChange={vi.fn()}
            environmentId={envId}
            initialPreset="research_report"
            initialGoal="Compare SQLite indexing algorithms"
            launchOvernight={launchOvernight}
          />
        </RegistryProvider>,
      );
    });

    expect(document.body.querySelector('[data-overnight-branch="true"]')).toBeNull();
    expect(document.body.querySelector('[data-overnight-verification="true"]')).toBeNull();

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-overnight-submit="true"]')!.click();
      await Promise.resolve();
    });

    const err = document.body.querySelector('[data-overnight-error="true"]');
    expect(err?.textContent).toContain("No ready local inference server is available.");
  });
});
