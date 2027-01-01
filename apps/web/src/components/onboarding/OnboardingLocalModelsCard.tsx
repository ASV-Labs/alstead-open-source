import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  selectBestModelForUseCase,
  WS_METHODS,
  type EnvironmentId,
  type LocalModelEntry,
  type LocalModelFit,
  type LocalModelPullList,
  type LocalModelPullState,
  type LocalModelsScanResult,
  type LocalModelUseCaseFilter,
} from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FilmIcon,
  ImageIcon,
  Loader2Icon,
  RefreshCwIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const localModelsSetupOllamaCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-models:setup-ollama",
  tag: WS_METHODS.localModelsSetupOllama,
});
const GIB = 1024 ** 3;

function formatTokPerSecRange(
  range: { readonly min: number; readonly max: number } | null | undefined,
): string | null {
  if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max)) return null;
  if (range.min === range.max) return `~${range.min} tok/s`;
  return `~${range.min}–${range.max} tok/s`;
}

const USE_CASE_TABS: ReadonlyArray<{
  readonly id: LocalModelUseCaseFilter;
  readonly label: string;
}> = [
  { id: "all", label: "All" },
  { id: "coding", label: "Coding" },
  { id: "image_generation", label: "Image Gen" },
  { id: "video_generation", label: "Video Gen" },
];

const FIT_LABEL: Record<LocalModelFit, string> = {
  fits: "Runs well",
  tight: "Runs slowly",
  too_big: "Too big",
};

const FIT_VARIANT: Record<LocalModelFit, "success" | "warning" | "error"> = {
  fits: "success",
  tight: "warning",
  too_big: "error",
};

function formatGb(bytes: number | null): string {
  if (bytes === null) return "Unknown";
  return `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GB`;
}

function repoIdFromTag(tag: string): string {
  return tag.startsWith("hf.co/") ? tag.slice("hf.co/".length) : tag;
}

function TabIcon({ id }: { readonly id: LocalModelUseCaseFilter }) {
  switch (id) {
    case "coding":
      return <Code2Icon className="size-3" aria-hidden />;
    case "image_generation":
      return <ImageIcon className="size-3" aria-hidden />;
    case "video_generation":
      return <FilmIcon className="size-3" aria-hidden />;
    default:
      return <SparklesIcon className="size-3" aria-hidden />;
  }
}

export interface OnboardingLocalModelsCardTestOverrides {
  readonly scan?: LocalModelsScanResult;
  readonly pulls?: LocalModelPullList;
  readonly canOperate?: boolean;
  readonly onInstall?: (tag: string) => Promise<void>;
  readonly onCancelPull?: (tag: string) => Promise<void>;
}

/**
 * First-class local AI provider card for WelcomeWizard Step 2 ("Connect your providers").
 * Detects hardware + local runtimes (Ollama, LM Studio, MLX), surfaces already-installed
 * weights, and lets first-time users pick & install the best offline model by use case.
 */
export function OnboardingLocalModelsCard({
  environmentId,
  testOverrides,
}: {
  readonly environmentId: EnvironmentId;
  readonly testOverrides?: OnboardingLocalModelsCardTestOverrides;
}) {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperate = testOverrides?.canOperate ?? canOperateScope;

  const hasLocalModelsRpc =
    typeof serverEnvironment.localModelsScan === "function" &&
    typeof serverEnvironment.localModelsPullStatus === "function" &&
    serverEnvironment.localModelsPull !== undefined;

  if (testOverrides !== undefined || !hasLocalModelsRpc || !canRead) {
    return (
      <OnboardingLocalModelsCardBody
        environmentId={environmentId}
        canOperate={canOperate}
        hasLocalModelsRpc={hasLocalModelsRpc}
        scanData={testOverrides?.scan ?? null}
        scanPending={false}
        pullsData={testOverrides?.pulls ?? null}
        refreshPulls={() => undefined}
        refreshScan={() => undefined}
        testOverrides={testOverrides}
      />
    );
  }

  return <LiveOnboardingLocalModelsCard environmentId={environmentId} canOperate={canOperate} />;
}

function LiveOnboardingLocalModelsCard({
  environmentId,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
}) {
  const scan = useEnvironmentQuery(serverEnvironment.localModelsScan({ environmentId, input: {} }));
  const pulls = useEnvironmentQuery(
    serverEnvironment.localModelsPullStatus({ environmentId, input: {} }),
  );
  return (
    <OnboardingLocalModelsCardBody
      environmentId={environmentId}
      canOperate={canOperate}
      hasLocalModelsRpc
      scanData={scan.data}
      scanPending={scan.isPending}
      pullsData={pulls.data}
      refreshPulls={pulls.refresh}
      refreshScan={scan.refresh}
    />
  );
}

function OnboardingLocalModelsCardBody({
  environmentId,
  canOperate,
  hasLocalModelsRpc,
  scanData,
  scanPending,
  pullsData,
  refreshPulls,
  refreshScan,
  testOverrides,
}: {
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
  readonly hasLocalModelsRpc: boolean;
  readonly scanData: LocalModelsScanResult | null;
  readonly scanPending: boolean;
  readonly pullsData: LocalModelPullList | null;
  readonly refreshPulls: () => void;
  readonly refreshScan: () => void;
  readonly testOverrides?: OnboardingLocalModelsCardTestOverrides | undefined;
}) {
  const startPull = useAtomCommand(serverEnvironment.localModelsPull, { reportFailure: false });
  const setupOllamaCmd = useAtomCommand(localModelsSetupOllamaCommand, { reportFailure: false });

  const [expanded, setExpanded] = useState(false);
  const [useCase, setUseCase] = useState<LocalModelUseCaseFilter>("coding");
  const [actionError, setActionError] = useState<string | null>(null);
  const [settingUpOllama, setSettingUpOllama] = useState(false);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  const data = scanData;
  const activePulls = pullsData?.pulls ?? [];
  const pullByTag = new Map<string, LocalModelPullState>(
    activePulls.map((pull) => [pull.tag, pull]),
  );
  const anyPulling = activePulls.some((pull) => pull.status === "pulling");
  const ollamaRunning = data?.ollama.status === "running";
  const ollamaInstalledOnDisk = data?.ollama.installedOnDisk === true;

  const wasPulling = useRef(false);

  useEffect(() => {
    if (!anyPulling || testOverrides?.pulls !== undefined) return;
    const id = setInterval(refreshPulls, 1500);
    return () => clearInterval(id);
  }, [anyPulling, refreshPulls, testOverrides?.pulls]);

  useEffect(() => {
    if (wasPulling.current && !anyPulling && testOverrides?.scan === undefined) {
      refreshScan();
    }
    wasPulling.current = anyPulling;
  }, [anyPulling, refreshScan, testOverrides?.scan]);

  // Auto-detect Ollama coming online when the user returns to the window or while expanded.
  useEffect(() => {
    if (testOverrides?.scan !== undefined || !hasLocalModelsRpc || ollamaRunning) return;
    const onFocusOrVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        refreshScan();
      }
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    const pollId = expanded ? setInterval(refreshScan, 4000) : null;
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      if (pollId !== null) clearInterval(pollId);
    };
  }, [expanded, hasLocalModelsRpc, ollamaRunning, refreshScan, testOverrides?.scan]);

  const installedCount = useMemo(() => {
    if (!data) return 0;
    return (
      data.ollama.installed.length +
      (data.lmStudio.installed?.length ?? 0) +
      (data.llamaCpp?.installed.length ?? 0) +
      (data.mlx?.installed.length ?? 0)
    );
  }, [data]);

  const localReady =
    data !== null &&
    ((ollamaRunning && data.ollama.installed.length > 0) ||
      (data.lmStudio.status === "running" && (data.lmStudio.installed?.length ?? 0) > 0) ||
      (data.llamaCpp?.status === "running" && data.llamaCpp.installed.length > 0) ||
      (data.mlx?.installed.length ?? 0) > 0);

  const bestPick: LocalModelEntry | null = useMemo(
    () =>
      data ? selectBestModelForUseCase(data.models, useCase, data.hardware.freeDiskBytes) : null,
    [data, useCase],
  );

  const ensureOllamaReady = useCallback(async (): Promise<boolean> => {
    if (ollamaRunning) return true;
    if (!hasLocalModelsRpc) return false;
    setActionError(null);
    setSettingUpOllama(true);
    const result = await setupOllamaCmd({ environmentId, input: {} });
    setSettingUpOllama(false);
    refreshScan();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const err = squashAtomCommandFailure(result);
        setActionError(
          err instanceof Error && err.message.trim()
            ? err.message
            : "Couldn't install or start Ollama automatically.",
        );
      }
      return false;
    }
    if (result.value.status !== "running") {
      setActionError(
        result.value.message ??
          "Ollama was installed but is not responding yet. Click Check again.",
      );
      return false;
    }
    return true;
  }, [environmentId, hasLocalModelsRpc, ollamaRunning, refreshScan, setupOllamaCmd]);

  const install = useCallback(
    async (tag: string) => {
      if (testOverrides?.onInstall) {
        await testOverrides.onInstall(tag);
        return;
      }
      if (!hasLocalModelsRpc) return;
      setActionError(null);
      if (!ollamaRunning) {
        const ready = await ensureOllamaReady();
        if (!ready) return;
      }
      const result = await startPull({ environmentId, input: { tag } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const err = squashAtomCommandFailure(result);
        setActionError(
          err instanceof Error && err.message.trim()
            ? err.message
            : `Couldn't start downloading ${tag}.`,
        );
      }
      refreshPulls();
    },
    [
      ensureOllamaReady,
      environmentId,
      hasLocalModelsRpc,
      ollamaRunning,
      refreshPulls,
      startPull,
      testOverrides,
    ],
  );

  const cancelPull = useCallback(
    async (tag: string) => {
      if (testOverrides?.onCancelPull) {
        await testOverrides.onCancelPull(tag);
        return;
      }
      refreshPulls();
    },
    [refreshPulls, testOverrides],
  );

  const copyRepoId = useCallback((tag: string) => {
    const repoId = repoIdFromTag(tag);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(repoId);
    }
    setCopiedTag(tag);
    setTimeout(() => {
      setCopiedTag((current) => (current === tag ? null : current));
    }, 1800);
  }, []);

  const hardwareSummary = data
    ? data.hardware.unifiedMemory
      ? `${data.hardware.cpuModel} · ${formatGb(data.hardware.totalMemoryBytes)} unified`
      : data.hardware.gpuName
        ? `${data.hardware.gpuName} · ${formatGb(data.hardware.gpuMemoryBytes)} VRAM · ${formatGb(data.hardware.totalMemoryBytes)} RAM`
        : `${formatGb(data.hardware.totalMemoryBytes)} RAM`
    : null;

  const headline =
    data === null
      ? scanPending
        ? "Scanning hardware & local runtimes (Ollama, LM Studio, MLX)…"
        : "Run private offline models on this computer — no cloud account required."
      : localReady
        ? `${hardwareSummary} · ${installedCount} local ${installedCount === 1 ? "model" : "models"} ready`
        : ollamaRunning
          ? `${hardwareSummary} · Ollama running — pick a model to download`
          : `${hardwareSummary} · ~${formatGb(data.hardware.modelBudgetBytes)} room for offline models`;

  const activePull = bestPick ? pullByTag.get(bestPick.tag) : undefined;
  const isPullingBest = activePull?.status === "pulling";
  const pullPercent =
    isPullingBest && activePull.totalBytes > 0
      ? Math.floor((activePull.completedBytes / activePull.totalBytes) * 100)
      : null;

  return (
    <div className="rounded-lg border border-border bg-background">
      <div className="flex items-center gap-3 px-4 py-4">
        <CpuIcon className="size-5 shrink-0 text-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">Local Models</span>
            <Badge variant="outline">$0 · Private</Badge>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed break-words text-muted-foreground">
            {headline}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {localReady ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success-foreground">
              <CheckIcon className="size-3.5" />
              Ready
            </span>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {localReady ? "Models" : "Set up"}
            {expanded ? (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden />
            )}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="space-y-3 border-t border-border/70 px-4 py-3.5 text-xs">
          {data === null ? (
            <p className="text-muted-foreground">
              Run local models privately through Ollama, LM Studio, or MLX. You can configure models
              and abliterated options anytime in Settings → Local models.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">Best pick by use case</span>
                <div
                  role="group"
                  aria-label="Onboarding local model use case"
                  className="flex flex-wrap items-center gap-1"
                >
                  {USE_CASE_TABS.map((tab) => (
                    <Button
                      key={tab.id}
                      size="xs"
                      variant={useCase === tab.id ? "default" : "outline"}
                      aria-pressed={useCase === tab.id}
                      onClick={() => setUseCase(tab.id)}
                    >
                      <TabIcon id={tab.id} />
                      {tab.label}
                    </Button>
                  ))}
                </div>
              </div>

              {!ollamaRunning && bestPick?.runtime !== "diffusers" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2">
                  <span className="text-muted-foreground">
                    {settingUpOllama
                      ? ollamaInstalledOnDisk
                        ? "Starting Ollama in the background…"
                        : "Downloading, verifying, and starting Ollama in-app…"
                      : ollamaInstalledOnDisk
                        ? "Ollama is installed on this computer — start it for 1-click model downloads."
                        : "Install Ollama in-app for 1-click local model downloads (no browser needed)."}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="default"
                      disabled={!canOperate || settingUpOllama || !hasLocalModelsRpc}
                      onClick={() => void ensureOllamaReady()}
                    >
                      {settingUpOllama ? (
                        <Loader2Icon className="size-3 animate-spin" aria-hidden />
                      ) : (
                        <DownloadIcon className="size-3" aria-hidden />
                      )}
                      {settingUpOllama
                        ? ollamaInstalledOnDisk
                          ? "Starting…"
                          : "Installing…"
                        : ollamaInstalledOnDisk
                          ? "Start Ollama"
                          : "Install Ollama"}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={scanPending || settingUpOllama}
                      onClick={refreshScan}
                    >
                      <RefreshCwIcon
                        className={`size-3 ${scanPending ? "animate-spin" : ""}`}
                        aria-hidden
                      />
                      Check again
                    </Button>
                  </div>
                </div>
              ) : null}

              {bestPick ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/20 px-3 py-2.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{bestPick.name}</span>
                      <Badge variant={FIT_VARIANT[bestPick.fit]}>{FIT_LABEL[bestPick.fit]}</Badge>
                      {formatTokPerSecRange(bestPick.estimatedTokPerSec) ? (
                        <Badge variant="outline">
                          <span className="tabular-nums">
                            {formatTokPerSecRange(bestPick.estimatedTokPerSec)}
                          </span>
                        </Badge>
                      ) : null}
                      {bestPick.runtime === "diffusers" ? (
                        <Badge variant="outline">ComfyUI / Diffusers</Badge>
                      ) : null}
                      {bestPick.installed ? <Badge variant="info">Installed</Badge> : null}
                    </div>
                    <p className="text-muted-foreground">{bestPick.summary}</p>
                    <p className="text-muted-foreground">
                      {bestPick.maker} · {formatGb(bestPick.downloadBytes)} download
                    </p>
                  </div>

                  <div className="shrink-0">
                    {bestPick.runtime === "diffusers" ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => copyRepoId(bestPick.tag)}
                        >
                          {copiedTag === bestPick.tag ? (
                            <CheckIcon className="size-3" />
                          ) : (
                            <CopyIcon className="size-3" />
                          )}
                          {copiedTag === bestPick.tag ? "Copied ID" : "Copy repo ID"}
                        </Button>
                        {bestPick.sourceUrl ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            render={
                              <a href={bestPick.sourceUrl} target="_blank" rel="noreferrer" />
                            }
                          >
                            Model page
                            <ExternalLinkIcon className="size-3" aria-hidden />
                          </Button>
                        ) : null}
                      </div>
                    ) : bestPick.installed ? (
                      <span className="inline-flex items-center gap-1 font-medium text-success-foreground">
                        <CheckIcon className="size-3.5" />
                        Ready to use
                      </span>
                    ) : isPullingBest ? (
                      <div className="flex items-center gap-2">
                        <span className="tabular-nums text-muted-foreground">
                          {pullPercent === null ? "Downloading…" : `${pullPercent}%`}
                        </span>
                        {testOverrides?.onCancelPull ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canOperate}
                            onClick={() => void cancelPull(bestPick.tag)}
                          >
                            Cancel
                          </Button>
                        ) : null}
                      </div>
                    ) : (
                      <Button
                        size="xs"
                        variant="default"
                        disabled={
                          !canOperate ||
                          settingUpOllama ||
                          bestPick.fit === "too_big" ||
                          (!ollamaRunning && !hasLocalModelsRpc && !testOverrides?.onInstall)
                        }
                        title={
                          bestPick.fit === "too_big"
                            ? "This model needs more memory than this computer has."
                            : !ollamaRunning
                              ? ollamaInstalledOnDisk
                                ? "Starts Ollama and downloads this model."
                                : "Installs Ollama in-app and downloads this model."
                              : undefined
                        }
                        onClick={() => void install(bestPick.tag)}
                      >
                        {settingUpOllama ? (
                          <Loader2Icon className="size-3 animate-spin" aria-hidden />
                        ) : (
                          <DownloadIcon className="size-3" aria-hidden />
                        )}
                        {settingUpOllama
                          ? "Setting up…"
                          : !ollamaRunning
                            ? "Set up & Install"
                            : "Install"}
                      </Button>
                    )}
                  </div>
                </div>
              ) : null}

              {actionError ? (
                <p role="alert" className="text-destructive-foreground">
                  {actionError}
                </p>
              ) : null}

              <p className="text-muted-foreground">
                {installedCount > 0
                  ? `Detected ${data.ollama.installed.length} Ollama, ${data.lmStudio.installed?.length ?? 0} LM Studio, and ${data.mlx?.installed.length ?? 0} MLX local weights. `
                  : null}
                Browse full hardware tiers, abliterated / uncensored options, and benchmarks anytime
                in Settings → Local models.
              </p>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
