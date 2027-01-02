import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  filterModelsByUseCase,
  selectBestModelForUseCase,
  trendingMatchesUseCase,
  WS_METHODS,
  type LocalModelCheckResult,
  type LocalModelEntry,
  type LocalModelFit,
  type LocalModelPullList,
  type LocalModelPullState,
  type LocalModelTierRecommendation,
  type LocalModelsScanResult,
  type LocalModelsTrendingResult,
  type LocalModelUseCaseFilter,
  type PopularTrendingModel,
  type ServerSettings,
} from "@alstead/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import {
  AlertTriangleIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FilmIcon,
  FlameIcon,
  ImageIcon,
  ShieldCheckIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ModelServersSettings, type InferenceSettingsRequest } from "./InferenceSettings";
import { LocalModelBenchmarkPanel } from "./LocalModelBenchmarkPanel";
import {
  formatMonthlyDownloads,
  formatTokPerSecRange,
  TIER_DISPLAY_META,
} from "./LocalModelSuggestions";
import { canSetUpLocalModels } from "./localModelSetup.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { CLIENT_OLLAMA_TAG_REGEX } from "./UseLocalModelDialog";
import { useLocalModelAccessByComputer } from "./useLocalModelAccess";

const GB = 1024 ** 3;
const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

const localModelsCancelPullCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-models:cancel-pull",
  tag: WS_METHODS.localModelsCancelPull,
});

const localModelsSetupOllamaCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-models:setup-ollama",
  tag: WS_METHODS.localModelsSetupOllama,
});

const localModelsTrendingCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-models:trending",
  tag: WS_METHODS.localModelsTrending,
});

const TIER_ORDER: ReadonlyArray<LocalModelTierRecommendation> = [
  "fast_small",
  "sweet_spot",
  "larger_smart",
];

const USE_CASE_OPTIONS: ReadonlyArray<{
  readonly id: LocalModelUseCaseFilter;
  readonly label: string;
  readonly bestPickTitle: string;
  readonly description: string;
}> = [
  {
    id: "all",
    label: "All",
    bestPickTitle: "Best pick for this computer",
    description:
      "Shows every rated local model across chat, coding, image generation, and video generation.",
  },
  {
    id: "coding",
    label: "Coding",
    bestPickTitle: "Best pick for Coding",
    description:
      "Prioritizes code-specialized and tool-calling models tuned for repository edits, diffs, and debugging.",
  },
  {
    id: "image_generation",
    label: "Image Generation",
    bestPickTitle: "Best pick for Image Generation",
    description:
      "Hardware-graded text-to-image models — 1-click install for Ollama-native image models plus ComfyUI / Diffusers / mflux weights.",
  },
  {
    id: "video_generation",
    label: "Video Generation",
    bestPickTitle: "Best pick for Video Generation",
    description:
      "Hardware-graded open-weights video models for ComfyUI, Diffusers, or MLX (Ollama does not run local video diffusion yet).",
  },
];

function UseCaseIcon({ useCase }: { readonly useCase: LocalModelUseCaseFilter }) {
  switch (useCase) {
    case "coding":
      return <Code2Icon className="size-3.5" aria-hidden />;
    case "image_generation":
      return <ImageIcon className="size-3.5" aria-hidden />;
    case "video_generation":
      return <FilmIcon className="size-3.5" aria-hidden />;
    default:
      return <SparklesIcon className="size-3.5" aria-hidden />;
  }
}

function repoIdFromTag(tag: string): string {
  return tag.startsWith("hf.co/") ? tag.slice("hf.co/".length) : tag;
}

function formatGb(bytes: number | null): string {
  if (bytes === null) return "Unknown";
  return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)} GB`;
}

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

const FIT_HELP: Record<LocalModelFit, string> = {
  fits: "Fits fully in this computer's GPU memory.",
  tight: "Spills into system memory. Expect slow answers.",
  too_big: "Needs more memory than this computer has.",
};

function describeHardware(scan: LocalModelsScanResult): string {
  const hw = scan.hardware;
  const memory = hw.unifiedMemory
    ? `${formatGb(hw.totalMemoryBytes)} unified memory`
    : hw.gpuName
      ? `${hw.gpuName}, ${formatGb(hw.gpuMemoryBytes)} VRAM, ${formatGb(hw.totalMemoryBytes)} RAM`
      : `${formatGb(hw.totalMemoryBytes)} RAM, no supported GPU found`;
  return `${hw.cpuModel} (${hw.cpuCount} cores) · ${memory}`;
}

function errorText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

export interface LocalModelsSettingsTestOverrides {
  readonly scan?: LocalModelsScanResult;
  readonly pulls?: LocalModelPullList;
  readonly trending?: LocalModelsTrendingResult;
  readonly canOperate?: boolean;
  readonly canWriteSettings?: boolean;
  readonly onInstall?: (tag: string) => Promise<void>;
  readonly onCancelPull?: (tag: string) => Promise<void>;
  readonly onToggleTrending?: (enabled: boolean) => Promise<void>;
}

/**
 * Settings → Local models: what this computer can run across Ollama / LM Studio / MLX,
 * 6-category real-work benchmarks, tiered recommendations with tok/s estimates,
 * abliterated catalog with provenance + disclaimer, opt-out trending feed, and custom tag pulls.
 */
export function LocalModelsSettingsPanel({
  request = null,
  onRequestHandled,
  testOverrides,
}: {
  /** Opens Use a local model or Find server, as links from the command palette and composer do. */
  readonly request?: InferenceSettingsRequest | null;
  readonly onRequestHandled?: () => void;
  readonly testOverrides?: LocalModelsSettingsTestOverrides;
}) {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteScope = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperate = testOverrides?.canOperate ?? canOperateScope;
  const canWriteSettings = testOverrides?.canWriteSettings ?? canWriteScope;

  const serverSettings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  const scan = useEnvironmentQuery(
    testOverrides?.scan !== undefined || environmentId === null || !canRead
      ? null
      : serverEnvironment.localModelsScan({ environmentId, input: {} }),
  );
  const pulls = useEnvironmentQuery(
    testOverrides?.pulls !== undefined || environmentId === null || !canRead
      ? null
      : serverEnvironment.localModelsPullStatus({ environmentId, input: {} }),
  );
  const startPull = useAtomCommand(serverEnvironment.localModelsPull, { reportFailure: false });
  const setupOllamaCmd = useAtomCommand(localModelsSetupOllamaCommand, { reportFailure: false });
  const cancelPullCmd = useAtomCommand(localModelsCancelPullCommand, { reportFailure: false });
  const runCheck = useAtomCommand(serverEnvironment.localModelsCheck, { reportFailure: false });
  const fetchTrendingCmd = useAtomCommand(localModelsTrendingCommand, { reportFailure: false });
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const navigate = useNavigate();
  const [setupAccess] = useLocalModelAccessByComputer(
    useMemo(() => (environment ? [environment] : []), [environment]),
  );
  const useInChat =
    environmentId !== null && setupAccess !== undefined && canSetUpLocalModels(setupAccess)
      ? () =>
          void navigate({
            to: "/settings/local-models",
            search: { machine: environmentId, setup: "local" },
          })
      : undefined;

  const [actionError, setActionError] = useState<string | null>(null);
  const [settingUpOllama, setSettingUpOllama] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, LocalModelCheckResult>>({});
  const [customTag, setCustomTag] = useState("");
  const [useCase, setUseCase] = useState<LocalModelUseCaseFilter>("all");
  const [copiedRepoTag, setCopiedRepoTag] = useState<string | null>(null);
  const [showAbliterated, setShowAbliterated] = useState(false);
  const [trending, setTrending] = useState<LocalModelsTrendingResult | null>(
    testOverrides?.trending ?? null,
  );
  const [trendingLoading, setTrendingLoading] = useState(false);
  const [localTrendingEnabled, setLocalTrendingEnabled] = useState<boolean | null>(null);

  const trendingEnabled =
    localTrendingEnabled ??
    testOverrides?.trending?.enabled ??
    serverSettings?.localModelsTrendingEnabled ??
    true;

  const activePulls = testOverrides?.pulls?.pulls ?? pulls.data?.pulls ?? [];
  const pullByTag = new Map<string, LocalModelPullState>(
    activePulls.map((pull) => [pull.tag, pull]),
  );
  const anyPulling = activePulls.some((pull) => pull.status === "pulling");

  const refreshPulls = pulls.refresh;
  const refreshScan = scan.refresh;
  const wasPulling = useRef(false);
  useEffect(() => {
    if (!anyPulling || testOverrides?.pulls !== undefined) return;
    const id = setInterval(refreshPulls, 1500);
    return () => clearInterval(id);
  }, [anyPulling, refreshPulls, testOverrides?.pulls]);
  useEffect(() => {
    if (wasPulling.current && !anyPulling && testOverrides?.scan === undefined) refreshScan();
    wasPulling.current = anyPulling;
  }, [anyPulling, refreshScan, testOverrides?.scan]);

  const data = testOverrides?.scan ?? scan.data;
  const ollamaRunning = data?.ollama.status === "running";
  const ollamaInstalledOnDisk = data?.ollama.installedOnDisk === true;

  // Auto-refresh scan on window focus/visibility and periodic poll so starting OR stopping
  // Ollama / llama.cpp updates the card promptly without getting stuck on stale "Running".
  useEffect(() => {
    if (testOverrides?.scan !== undefined || environmentId === null || !canRead) {
      return;
    }
    const onFocusOrVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        refreshScan();
      }
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    const id = setInterval(refreshScan, ollamaRunning ? 15_000 : 5_000);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      clearInterval(id);
    };
  }, [canRead, environmentId, ollamaRunning, refreshScan, testOverrides?.scan]);

  useEffect(() => {
    if (!trendingEnabled) {
      setTrending({ enabled: false, fetchedAt: null, models: [] });
      return;
    }
    if (testOverrides?.trending) {
      setTrending(testOverrides.trending);
      return;
    }
    if (environmentId === null || !canRead) return;
    let active = true;
    setTrendingLoading(true);
    void fetchTrendingCmd({
      environmentId,
      input: { task: useCase, includeUncensored: showAbliterated },
    }).then((res) => {
      if (!active) return;
      setTrendingLoading(false);
      if (res._tag === "Success") {
        setTrending(res.value);
      }
    });
    return () => {
      active = false;
    };
  }, [
    canRead,
    environmentId,
    fetchTrendingCmd,
    showAbliterated,
    testOverrides?.trending,
    trendingEnabled,
    useCase,
  ]);

  const ensureOllamaReady = useCallback(async (): Promise<boolean> => {
    if (ollamaRunning) return true;
    if (environmentId === null) return false;
    setActionError(null);
    setSettingUpOllama(true);
    const result = await setupOllamaCmd({ environmentId, input: {} });
    setSettingUpOllama(false);
    refreshScan();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, "Couldn't install or start Ollama automatically."));
      }
      return false;
    }
    if (result.value.status !== "running") {
      setActionError(
        result.value.message ?? "Ollama did not start yet. Open Ollama and click Scan again.",
      );
      return false;
    }
    return true;
  }, [environmentId, ollamaRunning, refreshScan, setupOllamaCmd]);

  const install = useCallback(
    async (tag: string) => {
      if (testOverrides?.onInstall) {
        await testOverrides.onInstall(tag);
        return;
      }
      if (environmentId === null) return;
      setActionError(null);
      if (!ollamaRunning) {
        const ready = await ensureOllamaReady();
        if (!ready) return;
      }
      const result = await startPull({ environmentId, input: { tag } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, `Couldn't start downloading ${tag}.`));
      }
      refreshPulls();
    },
    [ensureOllamaReady, environmentId, ollamaRunning, refreshPulls, startPull, testOverrides],
  );

  const cancelPull = useCallback(
    async (tag: string) => {
      if (testOverrides?.onCancelPull) {
        await testOverrides.onCancelPull(tag);
        return;
      }
      if (environmentId === null) return;
      setActionError(null);
      const result = await cancelPullCmd({ environmentId, input: { tag } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, `Couldn't cancel ${tag}.`));
      }
      refreshPulls();
    },
    [cancelPullCmd, environmentId, refreshPulls, testOverrides],
  );

  const check = useCallback(
    async (tag: string) => {
      if (environmentId === null) return;
      setActionError(null);
      setChecking(tag);
      const result = await runCheck({ environmentId, input: { tag } });
      setChecking(null);
      if (result._tag === "Success") {
        setChecks((current) => ({ ...current, [tag]: result.value }));
      } else if (!isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, `Couldn't check ${tag}.`));
      }
    },
    [environmentId, runCheck],
  );

  const toggleTrending = useCallback(
    async (nextEnabled: boolean) => {
      setLocalTrendingEnabled(nextEnabled);
      if (testOverrides?.onToggleTrending) {
        await testOverrides.onToggleTrending(nextEnabled);
        return;
      }
      if (environmentId === null) return;
      const result = await saveSettings({
        environmentId,
        input: { patch: { localModelsTrendingEnabled: nextEnabled } },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, "Couldn't update trending feed setting."));
      }
      if (!nextEnabled) {
        setTrending({ enabled: false, fetchedAt: null, models: [] });
      }
    },
    [environmentId, saveSettings, testOverrides],
  );

  const allModels = data?.models ?? [];
  const filteredModels = useMemo(
    () => filterModelsByUseCase(allModels, useCase),
    [allModels, useCase],
  );
  const standardModels = useMemo(
    () => filteredModels.filter((model) => model.catalogKind !== "abliterated"),
    [filteredModels],
  );
  const abliteratedModels = useMemo(
    () => filteredModels.filter((model) => model.catalogKind === "abliterated"),
    [filteredModels],
  );
  const recommended = useMemo(
    () => selectBestModelForUseCase(allModels, useCase, data?.hardware.freeDiskBytes ?? null),
    [allModels, data?.hardware.freeDiskBytes, useCase],
  );

  const useCaseCounts = useMemo(() => {
    const counts: Record<LocalModelUseCaseFilter, number> = {
      all: allModels.filter((m) => m.catalogKind !== "abliterated").length,
      coding: filterModelsByUseCase(allModels, "coding").filter(
        (m) => m.catalogKind !== "abliterated",
      ).length,
      image_generation: filterModelsByUseCase(allModels, "image_generation").filter(
        (m) => m.catalogKind !== "abliterated",
      ).length,
      video_generation: filterModelsByUseCase(allModels, "video_generation").filter(
        (m) => m.catalogKind !== "abliterated",
      ).length,
    };
    return counts;
  }, [allModels]);

  const activeUseCaseMeta =
    USE_CASE_OPTIONS.find((option) => option.id === useCase) ?? USE_CASE_OPTIONS[0]!;

  const tieredGroups = useMemo(() => {
    const rest = standardModels.filter((model) => model.tag !== recommended?.tag);
    return TIER_ORDER.map((tier) => ({
      tier,
      meta: TIER_DISPLAY_META[tier],
      models: rest.filter((model) => (model.tierRecommendation ?? "sweet_spot") === tier),
    })).filter((group) => group.models.length > 0);
  }, [recommended?.tag, standardModels]);

  const filteredTrendingModels = useMemo(
    () => (trending?.models ?? []).filter((model) => trendingMatchesUseCase(model, useCase)),
    [trending?.models, useCase],
  );

  const copyRepoId = useCallback((tag: string) => {
    const repoId = repoIdFromTag(tag);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(repoId);
    }
    setCopiedRepoTag(tag);
    setTimeout(() => {
      setCopiedRepoTag((current) => (current === tag ? null : current));
    }, 1800);
  }, []);

  const trimmedCustomTag = customTag.trim();
  const customTagValid =
    trimmedCustomTag.length > 0 && CLIENT_OLLAMA_TAG_REGEX.test(trimmedCustomTag);

  return (
    <SettingsPageContainer>
      <SettingsSection
        title="This computer"
        headerAction={
          <Button
            size="compact"
            variant="ghost"
            disabled={scan.isPending}
            onClick={refreshScan}
            aria-label="Scan again"
          >
            <RefreshIcon refreshing={scan.isPending} />
            Scan again
          </Button>
        }
      >
        {data === null ? (
          <SettingsRow
            title={scan.error ? "Scan failed" : "Scanning hardware"}
            description={scan.error ?? "Checking memory, GPU, disk and local model apps."}
          />
        ) : (
          <>
            <SettingsRow title="Hardware" description={describeHardware(data)} />
            <SettingsRow
              title="Room for models"
              description={`About ${formatGb(data.hardware.modelBudgetBytes)} can go to a model and still run at full speed. ${formatGb(data.hardware.freeDiskBytes)} free on disk.`}
            />
            <SettingsRow
              title="Ollama"
              description={
                data.ollama.status === "running"
                  ? `Running${data.ollama.version ? ` (version ${data.ollama.version})` : ""}. ${data.ollama.installed.length} model${data.ollama.installed.length === 1 ? "" : "s"} installed.`
                  : settingUpOllama
                    ? ollamaInstalledOnDisk
                      ? "Starting Ollama in the background…"
                      : "Downloading, verifying, and starting Ollama in-app…"
                    : ollamaInstalledOnDisk
                      ? "Installed on this computer, not running yet. Click Start Ollama or install any model to launch it automatically."
                      : "Not installed yet. Click Install Ollama or install any catalog model to set it up in-app."
              }
              status={
                <Badge variant={data.ollama.status === "running" ? "success" : "warning"}>
                  {data.ollama.status === "running"
                    ? "Running"
                    : ollamaInstalledOnDisk
                      ? "Stopped"
                      : "Not installed"}
                </Badge>
              }
              control={
                data.ollama.status !== "running" ? (
                  <Button
                    size="compact"
                    variant="default"
                    disabled={!canOperate || settingUpOllama || environmentId === null}
                    onClick={() => void ensureOllamaReady()}
                  >
                    {settingUpOllama
                      ? ollamaInstalledOnDisk
                        ? "Starting…"
                        : "Installing…"
                      : ollamaInstalledOnDisk
                        ? "Start Ollama"
                        : "Install Ollama"}
                  </Button>
                ) : undefined
              }
            />
            {data.llamaCpp ? (
              <SettingsRow
                title="llama.cpp / OpenAI server"
                description={
                  data.llamaCpp.status === "running"
                    ? `Listening at ${data.llamaCpp.baseUrl ?? "http://127.0.0.1:8080/v1"}. ${data.llamaCpp.installed.length} served model${data.llamaCpp.installed.length === 1 ? "" : "s"} detected.`
                    : "No local llama.cpp server detected on ports 8080 / 8000 / 30000. Optional."
                }
                status={
                  data.llamaCpp.status === "running" ? (
                    <Badge variant="success">Running</Badge>
                  ) : undefined
                }
              />
            ) : null}
            <SettingsRow
              title="LM Studio"
              description={
                data.lmStudio.status === "running"
                  ? `Local server running. ${data.lmStudio.installed?.length ?? 0} weight${(data.lmStudio.installed?.length ?? 0) === 1 ? "" : "s"} detected.`
                  : (data.lmStudio.installed?.length ?? 0) > 0
                    ? `Server not running. ${data.lmStudio.installed!.length} cached weight${data.lmStudio.installed!.length === 1 ? "" : "s"} found on disk.`
                    : "Its local server isn't running. Optional."
              }
            />
            {data.mlx ? (
              <SettingsRow
                title="MLX cache"
                description={
                  data.mlx.installed.length > 0
                    ? `${data.mlx.installed.length} local MLX weight${data.mlx.installed.length === 1 ? "" : "s"} detected in Hugging Face cache.`
                    : "No local MLX weights found."
                }
              />
            ) : null}
          </>
        )}
      </SettingsSection>

      <LocalModelBenchmarkPanel
        environmentId={environmentId}
        canOperate={canOperate}
        {...(environment?.label ? { computerLabel: environment.label } : {})}
      />

      <SettingsSection title="Filter by use case">
        <SettingsRow
          title="Task focus"
          description={activeUseCaseMeta.description}
          control={
            <div
              role="group"
              aria-label="Filter models by use case"
              className="flex flex-wrap items-center justify-end gap-1.5"
            >
              {USE_CASE_OPTIONS.map((option) => {
                const active = useCase === option.id;
                return (
                  <Button
                    key={option.id}
                    size="compact"
                    variant={active ? "default" : "outline"}
                    aria-pressed={active}
                    onClick={() => setUseCase(option.id)}
                  >
                    <UseCaseIcon useCase={option.id} />
                    <span>{option.label}</span>
                    {data !== null ? (
                      <span className="ml-0.5 text-2xs opacity-75 tabular-nums">
                        ({useCaseCounts[option.id]})
                      </span>
                    ) : null}
                  </Button>
                );
              })}
            </div>
          }
        />
      </SettingsSection>

      {recommended ? (
        <SettingsSection
          title={activeUseCaseMeta.bestPickTitle}
          icon={<UseCaseIcon useCase={useCase} />}
        >
          <ModelRow
            model={recommended}
            isHighlightedPick
            pull={pullByTag.get(recommended.tag)}
            check={checks[recommended.tag]}
            checking={checking === recommended.tag}
            canOperate={canOperate}
            ollamaRunning={data?.ollama.status === "running"}
            copiedRepo={copiedRepoTag === recommended.tag}
            onInstall={install}
            onCancelPull={cancelPull}
            onCheck={check}
            onCopyRepoId={copyRepoId}
            onUseInChat={useInChat}
          />
        </SettingsSection>
      ) : null}

      {actionError ? (
        <SettingsSection title="Problem" hideTitle>
          <SettingsRow title="That didn't work" description={actionError} />
        </SettingsSection>
      ) : null}

      {tieredGroups.map((group) => (
        <SettingsSection key={group.tier} title={group.meta.title}>
          <SettingsRow title={group.meta.title} description={group.meta.subtitle} />
          {group.models.map((model) => (
            <ModelRow
              key={model.tag}
              model={model}
              pull={pullByTag.get(model.tag)}
              check={checks[model.tag]}
              checking={checking === model.tag}
              canOperate={canOperate}
              ollamaRunning={data?.ollama.status === "running"}
              copiedRepo={copiedRepoTag === model.tag}
              onInstall={install}
              onCancelPull={cancelPull}
              onCheck={check}
              onCopyRepoId={copyRepoId}
              onUseInChat={useInChat}
            />
          ))}
        </SettingsSection>
      ))}

      {abliteratedModels.length > 0 ? (
        <SettingsSection
          title="Abliterated / Uncensored models"
          icon={<AlertTriangleIcon className="size-4 text-warning-foreground" />}
          headerAction={
            <Button
              size="compact"
              variant="ghost"
              onClick={() => setShowAbliterated((prev) => !prev)}
            >
              {showAbliterated ? "Hide" : `Show (${abliteratedModels.length})`}
            </Button>
          }
        >
          <SettingsRow
            title="Accuracy & provenance notice"
            description={ABLITERATED_ACCURACY_DISCLAIMER}
          />
          {showAbliterated ? (
            abliteratedModels.map((model) => (
              <ModelRow
                key={model.tag}
                model={model}
                pull={pullByTag.get(model.tag)}
                check={checks[model.tag]}
                checking={checking === model.tag}
                canOperate={canOperate}
                ollamaRunning={data?.ollama.status === "running"}
                copiedRepo={copiedRepoTag === model.tag}
                onInstall={install}
                onCancelPull={cancelPull}
                onCheck={check}
                onCopyRepoId={copyRepoId}
                onUseInChat={useInChat}
              />
            ))
          ) : (
            <SettingsRow
              title="Community-abliterated variants"
              description={`${abliteratedModels.length} hardware-graded abliterated models available with maker provenance. Standard models stay the primary recommendation.`}
            />
          )}
        </SettingsSection>
      ) : null}

      <SettingsSection
        title="Popular right now"
        icon={<FlameIcon className="size-4 text-foreground" />}
        headerAction={
          trendingEnabled ? (
            <Button
              size="compact"
              variant="ghost"
              disabled={!canWriteSettings && !testOverrides?.onToggleTrending}
              onClick={() => void toggleTrending(false)}
            >
              Turn off
            </Button>
          ) : (
            <Button
              size="compact"
              variant="outline"
              disabled={!canWriteSettings && !testOverrides?.onToggleTrending}
              onClick={() => void toggleTrending(true)}
            >
              Turn on
            </Button>
          )
        }
      >
        <SettingsRow
          title="Privacy notice"
          description={
            <span className="flex items-center gap-1.5">
              <ShieldCheckIcon className="size-3.5 shrink-0" />
              Public trending lists from Hugging Face &amp; Ollama — zero prompts, search terms,
              cookies, or computer identifiers are sent.
            </span>
          }
        />
        {!trendingEnabled ? (
          <SettingsRow
            title="Popular right now is turned off"
            description="No outbound requests are sent for trending models."
          />
        ) : trendingLoading && trending === null ? (
          <SettingsRow
            title="Loading popular models"
            description="Fetching public trending lists…"
          />
        ) : trending?.error ? (
          <SettingsRow title="Couldn't load trending models" description={trending.error} />
        ) : (trending?.models.length ?? 0) === 0 ? (
          <SettingsRow
            title="No trending models returned"
            description="Check your internet connection or try scanning again later."
          />
        ) : filteredTrendingModels.length === 0 ? (
          <SettingsRow
            title={`No trending ${activeUseCaseMeta.label.toLowerCase()} models in the current feed`}
            description="Switch to All to see the full Hugging Face & Ollama trending list, or use the hardware-graded recommendations above."
          />
        ) : (
          filteredTrendingModels.slice(0, 8).map((model: PopularTrendingModel) => {
            const pull = pullByTag.get(model.tag);
            const pulling = pull?.status === "pulling";
            const tokLabel = formatTokPerSecRange(model.estimatedTokPerSec);
            const downloads = formatMonthlyDownloads(model.downloadsMonthly);
            return (
              <SettingsRow
                key={model.id}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{model.name}</span>
                    {model.fit ? (
                      <Badge variant={FIT_VARIANT[model.fit]}>{FIT_LABEL[model.fit]}</Badge>
                    ) : null}
                    {tokLabel ? (
                      <Badge variant="outline">
                        <span className="tabular-nums">{tokLabel}</span>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  <span className="flex flex-col gap-0.5">
                    <span className="font-mono text-2xs">{model.tag}</span>
                    <span className="text-muted-foreground">
                      by {model.author}
                      {downloads ? ` · ${downloads} downloads` : ""}
                      {model.sizeBytesEstimate
                        ? ` · ~${formatGb(model.sizeBytesEstimate)} download`
                        : ""}
                    </span>
                  </span>
                }
                control={
                  pulling ? (
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={!canOperate}
                      onClick={() => void cancelPull(model.tag)}
                    >
                      Cancel
                    </Button>
                  ) : (
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={
                        !canOperate || data?.ollama.status !== "running" || model.fit === "too_big"
                      }
                      onClick={() => void install(model.tag)}
                    >
                      Install
                    </Button>
                  )
                }
              />
            );
          })
        )}
      </SettingsSection>

      <SettingsSection title="Pull any tag">
        <SettingsRow
          title="Custom tag"
          description={
            <span className="flex flex-col gap-1">
              <span>
                Install a verified community, abliterated, or custom tag like hf.co/Org/Model:Quant
                or owner/model:tag.
              </span>
              {trimmedCustomTag.length > 0 && !customTagValid ? (
                <span className="text-destructive-foreground">
                  Invalid tag format. Avoid spaces, URL schemes, "@", "?", "#", and "..".
                </span>
              ) : null}
            </span>
          }
          control={
            <span className="flex items-center gap-2">
              <Input
                aria-label="Custom model tag"
                placeholder="hf.co/Org/Model:Quant"
                value={customTag}
                onChange={(e) => setCustomTag(e.target.value)}
                size="compact"
                font="mono"
                className="w-56"
              />
              <Button
                size="compact"
                variant="outline"
                disabled={!canOperate || data?.ollama.status !== "running" || !customTagValid}
                onClick={() => void install(trimmedCustomTag)}
              >
                <DownloadIcon className="size-3.5" />
                Pull
              </Button>
            </span>
          }
        />
      </SettingsSection>

      <ModelServersSettings
        request={request}
        onRefreshed={refreshScan}
        {...(onRequestHandled ? { onRequestHandled } : {})}
      />
    </SettingsPageContainer>
  );
}

function ModelRow({
  model,
  isHighlightedPick = false,
  pull,
  check,
  checking,
  canOperate,
  ollamaRunning,
  copiedRepo,
  onInstall,
  onCancelPull,
  onCheck,
  onCopyRepoId,
  onUseInChat,
}: {
  model: LocalModelEntry;
  isHighlightedPick?: boolean;
  pull: LocalModelPullState | undefined;
  check: LocalModelCheckResult | undefined;
  checking: boolean;
  canOperate: boolean;
  ollamaRunning: boolean;
  copiedRepo: boolean;
  onInstall: (tag: string) => void;
  onCancelPull: (tag: string) => void;
  onCheck: (tag: string) => void;
  onCopyRepoId: (tag: string) => void;
  /** Opens Use a local model for this computer; absent when this connection can't set one up. */
  onUseInChat: (() => void) | undefined;
}) {
  const pulling = pull?.status === "pulling";
  const percent =
    pulling && pull.totalBytes > 0
      ? Math.floor((pull.completedBytes / pull.totalBytes) * 100)
      : null;
  const tokLabel = formatTokPerSecRange(model.estimatedTokPerSec);
  const downloads = formatMonthlyDownloads(model.provenance?.downloadsMonthly);
  const tasks = model.tasks ?? [];
  const isImageGen = tasks.includes("image_generation");
  const isVideoGen = tasks.includes("video_generation");
  const isMediaGen = isImageGen || isVideoGen;
  const isExternalRuntime = model.runtime === "diffusers";

  const facts = isMediaGen
    ? [
        model.maker,
        `${formatGb(model.downloadBytes)} download`,
        isExternalRuntime
          ? "ComfyUI / Diffusers / MLX"
          : "Ollama native image generation (experimental)",
      ].join(" · ")
    : [
        `${model.maker}`,
        `${formatGb(model.downloadBytes)} download`,
        `${Math.round(model.contextTokens / 1000)}K context`,
        model.toolCalling ? "uses tools" : "no tool use",
        ...(model.vision ? ["reads images"] : []),
      ].join(" · ");

  const control = isExternalRuntime ? (
    <span className="flex items-center gap-2">
      <Button size="compact" variant="outline" onClick={() => onCopyRepoId(model.tag)}>
        {copiedRepo ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        {copiedRepo ? "Copied ID" : "Copy repo ID"}
      </Button>
      {model.sourceUrl ? (
        <Button
          size="compact"
          variant="ghost"
          render={<a href={model.sourceUrl} target="_blank" rel="noreferrer" />}
        >
          Model page
          <ExternalLinkIcon className="size-3" aria-hidden />
        </Button>
      ) : null}
    </span>
  ) : model.installed ? (
    <span className="flex items-center gap-2">
      {!isMediaGen ? (
        <Button
          size="compact"
          variant="outline"
          disabled={!canOperate || !ollamaRunning || checking}
          onClick={() => onCheck(model.tag)}
        >
          {checking ? "Checking…" : "Check"}
        </Button>
      ) : null}
      {onUseInChat && !isMediaGen ? (
        <Button size="compact" variant="outline" disabled={!ollamaRunning} onClick={onUseInChat}>
          Use in a chat
        </Button>
      ) : null}
    </span>
  ) : pulling ? (
    <span className="flex items-center gap-2">
      <span className="text-xs tabular-nums text-muted-foreground">
        {percent === null ? "Starting…" : `${percent}%`}
      </span>
      <Button
        size="compact"
        variant="outline"
        disabled={!canOperate}
        onClick={() => onCancelPull(model.tag)}
      >
        Cancel
      </Button>
    </span>
  ) : (
    <Button
      size="compact"
      variant={model.recommended || isHighlightedPick ? "default" : "outline"}
      disabled={!canOperate || model.fit === "too_big"}
      title={
        model.fit === "too_big"
          ? "This model needs more memory than this computer has."
          : !ollamaRunning
            ? "Sets up Ollama in-app and downloads this model."
            : undefined
      }
      onClick={() => onInstall(model.tag)}
    >
      {ollamaRunning ? "Install" : "Set up & Install"}
    </Button>
  );

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          {model.name}
          <Badge variant={FIT_VARIANT[model.fit]} title={FIT_HELP[model.fit]}>
            {FIT_LABEL[model.fit]}
          </Badge>
          {isImageGen ? <Badge variant="secondary">Image gen</Badge> : null}
          {isVideoGen ? <Badge variant="secondary">Video gen</Badge> : null}
          {isExternalRuntime ? (
            <Badge variant="outline">ComfyUI / Diffusers</Badge>
          ) : isImageGen ? (
            <Badge variant="outline">Ollama</Badge>
          ) : null}
          {tokLabel ? (
            <Badge variant="outline" title={model.estimatedTokPerSec?.basis}>
              <span className="tabular-nums">{tokLabel}</span>
            </Badge>
          ) : null}
          {model.installed ? <Badge variant="info">Installed</Badge> : null}
        </span>
      }
      description={
        <span className="flex flex-col gap-1">
          <span>{model.summary}</span>
          {model.provenance ? (
            <span className="text-2xs text-muted-foreground">
              Abliterated by{" "}
              <span className="font-medium text-foreground">{model.provenance.abliteratedBy}</span>{" "}
              from <span className="font-mono">{model.provenance.baseModel}</span>
              {downloads ? ` · ${downloads} downloads` : ""}
            </span>
          ) : null}
          <span>Good for: {model.goodFor.join(", ")}.</span>
          <span className="text-muted-foreground">{facts}</span>
          {pull?.status === "failed" ? (
            <span className="text-destructive-foreground">
              Download failed{pull.message ? `: ${pull.message}` : "."}
            </span>
          ) : null}
          {check ? <CheckSummary check={check} /> : null}
        </span>
      }
      control={control}
    />
  );
}

function CheckSummary({ check }: { check: LocalModelCheckResult }) {
  return (
    <span className="flex flex-col gap-0.5">
      {check.steps.map((step) => (
        <span key={step.label} className="flex items-start gap-1.5">
          {step.ok ? (
            <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
          ) : (
            <XIcon className="mt-0.5 size-3.5 shrink-0 text-destructive-foreground" />
          )}
          <span>
            {step.label}
            {step.detail ? ` — ${step.detail}` : ""}
          </span>
        </span>
      ))}
      {check.tokensPerSecond !== null ? (
        <span className="text-muted-foreground">
          Speed: {check.tokensPerSecond.toFixed(1)} tokens per second
        </span>
      ) : null}
    </span>
  );
}
