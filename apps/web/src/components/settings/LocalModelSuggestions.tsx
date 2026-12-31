import { useAtomValue } from "@effect/atom-react";
import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  AuthSettingsWriteScope,
  WS_METHODS,
  type EnvironmentId,
  type InferenceDiscoveredServer,
  type InferenceModelPullProgress,
  type LocalModelFit,
  type LocalModelTierRecommendation,
  type LocalModelsTrendingInput,
  type LocalModelsTrendingResult,
  type PopularTrendingModel,
} from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import {
  CATALOG_CONTEXT_TOKENS,
  type CatalogModel,
  type LocalModelSuggestion,
  suggestLocalModels,
} from "@alstead/client-runtime/state/local-model-catalog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  AlertTriangleIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FlameIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { computerHardwareAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ModelFitLabel } from "./ModelFitBadge";
import { describeModelFit, formatDownloadSize, formatMemory } from "./modelFit.logic";

const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";

const localModelsTrendingCommand = createEnvironmentRpcCommand(connectionAtomRuntimeSafe(), {
  label: "local-models:trending",
  tag: WS_METHODS.localModelsTrending,
});

function connectionAtomRuntimeSafe() {
  // Imported lazily in module scope via static import below.
  return connectionAtomRuntime;
}

import { connectionAtomRuntime } from "../../connection/runtime";

export const TIER_DISPLAY_META: Record<
  LocalModelTierRecommendation,
  { readonly title: string; readonly subtitle: string }
> = {
  fast_small: {
    title: "Fast & smaller",
    subtitle: "Quickest replies with the lightest memory footprint.",
  },
  sweet_spot: {
    title: "Sweet spot — Recommended",
    subtitle: "Best balance of tool calling, coding accuracy, and speed on this machine.",
  },
  larger_smart: {
    title: "Larger & smarter",
    subtitle: "Maximum reasoning and long-context depth that still fits.",
  },
};

const TIER_ORDER: ReadonlyArray<LocalModelTierRecommendation> = [
  "fast_small",
  "sweet_spot",
  "larger_smart",
];

const FIT_BADGE_LABEL: Record<LocalModelFit, string> = {
  fits: "Fits",
  tight: "Tight",
  too_big: "Too big",
};

const FIT_BADGE_VARIANT: Record<LocalModelFit, "success" | "warning" | "error"> = {
  fits: "success",
  tight: "warning",
  too_big: "error",
};

export function formatTokPerSecRange(
  est:
    | { readonly minTokPerSec: number; readonly maxTokPerSec: number }
    | { readonly min: number; readonly max: number }
    | null
    | undefined,
): string | null {
  if (!est) return null;
  const min = "minTokPerSec" in est ? est.minTokPerSec : est.min;
  const max = "maxTokPerSec" in est ? est.maxTokPerSec : est.max;
  return `~${min}–${max} tok/s`;
}

export function formatMonthlyDownloads(count: number | undefined): string | null {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return null;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M/mo`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k/mo`;
  return `${count}/mo`;
}

type Pull =
  | {
      readonly tag: string;
      readonly controller: AbortController;
      readonly progress: InferenceModelPullProgress | null;
    }
  | { readonly tag: string; readonly failed: string };

/** "Downloading 3.2 GB of 19 GB", or Ollama's own words for a step without a size. */
function describePullProgress(progress: InferenceModelPullProgress | null): string {
  if (progress === null) return "Starting…";
  if (progress.totalBytes !== undefined && progress.completedBytes !== undefined) {
    return `Downloading ${formatDownloadSize(progress.completedBytes)} of ${formatDownloadSize(progress.totalBytes)}`;
  }
  return progress.status.charAt(0).toUpperCase() + progress.status.slice(1);
}

export interface LocalModelSuggestionsTestOverrides {
  readonly trending?: LocalModelsTrendingResult;
  readonly onFetchTrending?: (
    input: LocalModelsTrendingInput,
  ) => Promise<LocalModelsTrendingResult>;
  readonly onToggleTrending?: (enabled: boolean) => Promise<void>;
  readonly onPullTag?: (tag: string) => Promise<void>;
}

/**
 * "Picked for <computer>": 3 plain-English tiers (`Fast & smaller`, `Sweet spot — Recommended`,
 * `Larger & smarter`) with projected `tok/s`, a hardware-graded `Abliterated / Uncensored models`
 * section with maker provenance and accuracy disclaimer, and an opt-out `Popular right now` feed.
 */
export function LocalModelSuggestions({
  environmentId,
  computerLabel,
  ollama,
  disabled,
  installedTags,
  onPullingChange,
  onPulled,
  testOverrides,
}: {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  /** Ollama found on the computer, which can download a model. */
  readonly ollama: InferenceDiscoveredServer | undefined;
  readonly disabled: boolean;
  readonly installedTags?: ReadonlySet<string>;
  /** Whether a download runs, so the dialog keeps this section on screen until it ends. */
  readonly onPullingChange: (pulling: boolean) => void;
  /** Called once Ollama has the model, with the Ollama server and the model's id there. */
  readonly onPulled: (baseUrl: string, modelId: string) => void;
  readonly testOverrides?: LocalModelSuggestionsTestOverrides;
}) {
  const hardware = AsyncResult.getOrElse(
    useAtomValue(computerHardwareAtom(environmentId)),
    () => null,
  );
  const settings = useEnvironmentSettings(environmentId);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const pullSupported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .inferenceModelPull === true;
  const mayPull = useAtomValue(serverEnvironment.pullInferenceModel.permissionAtom(environmentId));
  const pullModel = useAtomCommand(serverEnvironment.pullInferenceModel, { reportFailure: false });
  const fetchTrendingCmd = useAtomCommand(localModelsTrendingCommand, { reportFailure: false });
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const [pull, setPull] = useState<Pull | null>(null);
  const [showAbliterated, setShowAbliterated] = useState(false);
  const [trending, setTrending] = useState<LocalModelsTrendingResult | null>(
    testOverrides?.trending ?? null,
  );
  const [trendingLoading, setTrendingLoading] = useState(false);
  const [trendingTogglePending, setTrendingTogglePending] = useState(false);
  const [localTrendingEnabled, setLocalTrendingEnabled] = useState<boolean | null>(null);

  const trendingEnabled =
    localTrendingEnabled ?? testOverrides?.trending?.enabled ?? settings.localModelsTrendingEnabled;

  const pulling = pull !== null && "controller" in pull;
  useEffect(() => onPullingChange(pulling), [onPullingChange, pulling]);
  // Closing the dialog stops a download in progress.
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  const loadTrending = useCallback(
    async (forceRefresh = false) => {
      if (!trendingEnabled) {
        setTrending({ enabled: false, fetchedAt: null, models: [] });
        return;
      }
      setTrendingLoading(true);
      try {
        if (testOverrides?.onFetchTrending) {
          const res = await testOverrides.onFetchTrending({ forceRefresh });
          setTrending(res);
          return;
        }
        if (testOverrides?.trending) {
          setTrending(testOverrides.trending);
          return;
        }
        const cmdRes = await fetchTrendingCmd({
          environmentId,
          input: { forceRefresh },
        });
        if (cmdRes._tag === "Success") {
          setTrending(cmdRes.value);
        }
      } finally {
        setTrendingLoading(false);
      }
    },
    [environmentId, fetchTrendingCmd, testOverrides, trendingEnabled],
  );

  useEffect(() => {
    if (!trendingEnabled) {
      setTrending({ enabled: false, fetchedAt: null, models: [] });
      return;
    }
    if (testOverrides?.trending && !testOverrides.onFetchTrending) {
      setTrending(testOverrides.trending);
      return;
    }
    void loadTrending(false);
  }, [loadTrending, testOverrides, trendingEnabled]);

  const handleToggleTrending = async (nextEnabled: boolean) => {
    setTrendingTogglePending(true);
    try {
      setLocalTrendingEnabled(nextEnabled);
      if (testOverrides?.onToggleTrending) {
        await testOverrides.onToggleTrending(nextEnabled);
      } else {
        await saveSettings({
          environmentId,
          input: { patch: { localModelsTrendingEnabled: nextEnabled } },
        });
      }
      if (!nextEnabled) {
        setTrending({ enabled: false, fetchedAt: null, models: [] });
      }
    } finally {
      setTrendingTogglePending(false);
    }
  };

  const standardSuggestions = useMemo(
    () => (hardware === null ? [] : suggestLocalModels(hardware, 16)),
    [hardware],
  );

  const tieredSuggestions = useMemo(() => {
    const byTier = new Map<LocalModelTierRecommendation, Array<LocalModelSuggestion>>();
    for (const tier of TIER_ORDER) byTier.set(tier, []);
    for (const s of standardSuggestions) {
      const tier = s.model.tierRecommendation ?? "sweet_spot";
      byTier.get(tier)?.push(s);
    }
    return TIER_ORDER.map((tier) => ({
      tier,
      meta: TIER_DISPLAY_META[tier],
      items: (byTier.get(tier) ?? []).slice(0, 2),
    })).filter((group) => group.items.length > 0);
  }, [standardSuggestions]);

  const abliteratedSuggestions = useMemo(
    () =>
      hardware === null
        ? []
        : suggestLocalModels(hardware, 16, { includeAbliterated: true }).filter(
            (s) => s.model.catalogKind === "abliterated",
          ),
    [hardware],
  );

  if (hardware === null) return null;
  const canGet =
    testOverrides?.onPullTag !== undefined || (ollama !== undefined && pullSupported && mayPull);

  const getTag = async (tag: string) => {
    if (testOverrides?.onPullTag) {
      await testOverrides.onPullTag(tag);
      return;
    }
    if (ollama === undefined) return;
    const controller = new AbortController();
    running.current = controller;
    setPull({ tag, controller, progress: null });
    const result = await pullModel({
      environmentId,
      input: {
        payload: { baseUrl: ollama.baseUrl, model: tag },
        onValue: (progress) =>
          setPull((current) =>
            current !== null && "controller" in current && current.controller === controller
              ? { ...current, progress }
              : current,
          ),
        signal: controller.signal,
      },
    });
    if (running.current === controller) running.current = null;
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setPull({
        tag,
        failed: error instanceof Error ? error.message : "The download failed.",
      });
      return;
    }
    setPull(null);
    if (result.value === "done") {
      onPulled(ollama.baseUrl, tag.includes(":") ? tag : `${tag}:latest`);
    }
  };

  const renderSuggestionCard = (suggestion: LocalModelSuggestion) => {
    const { model, estimate, estimatedTokPerSec } = suggestion;
    const current = pull?.tag === model.tag ? pull : null;
    const lowOnDisk =
      hardware.freeDiskBytes !== undefined && hardware.freeDiskBytes < model.downloadBytes;
    const tokLabel = formatTokPerSecRange(estimatedTokPerSec);
    const isInstalled = installedTags?.has(model.tag) ?? false;
    const downloads = formatMonthlyDownloads(model.provenance?.downloadsMonthly);

    return (
      <li
        key={model.tag}
        className="grid gap-1.5 rounded-lg border border-input bg-muted/25 px-3 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{model.name}</span>
          <span className="font-mono text-muted-foreground">{model.tag}</span>
          <ModelFitLabel estimate={estimate} description={describeModelFit(estimate, hardware)} />
          {tokLabel ? (
            <Badge variant="outline" size="sm">
              <span className="tabular-nums">{tokLabel}</span>
            </Badge>
          ) : null}
          {isInstalled ? (
            <Badge variant="info" size="sm">
              Already installed
            </Badge>
          ) : null}
        </div>
        <p className="text-muted-foreground">{model.note}</p>
        {model.provenance ? (
          <p className="text-2xs text-muted-foreground">
            Abliterated by{" "}
            <span className="font-medium text-foreground">{model.provenance.abliteratedBy}</span>{" "}
            from <span className="font-mono">{model.provenance.baseModel}</span>
            {downloads ? ` · ${downloads} downloads` : ""}
          </p>
        ) : null}
        <p className="text-muted-foreground">
          {formatDownloadSize(model.downloadBytes)} download · needs about{" "}
          {formatMemory(estimate.neededBytes)} of memory at{" "}
          {Math.min(CATALOG_CONTEXT_TOKENS, model.contextWindow) / 1024}K context
        </p>
        {lowOnDisk && hardware.freeDiskBytes !== undefined ? (
          <p className="text-warning">
            Only {formatDownloadSize(hardware.freeDiskBytes)} is free on the disk that holds Alstead
            Workshop's data.
          </p>
        ) : null}
        {current !== null && "controller" in current ? (
          <div className="flex items-center gap-2">
            <div className="grid min-w-0 flex-1 gap-1">
              <p role="status" className="text-muted-foreground tabular-nums">
                {describePullProgress(current.progress)}
              </p>
              <div className="h-1">
                {current.progress?.totalBytes !== undefined ? (
                  <progress
                    aria-label={`${model.name} download`}
                    className="block h-1 w-full accent-foreground"
                    value={current.progress.completedBytes ?? 0}
                    max={current.progress.totalBytes}
                  />
                ) : null}
              </div>
            </div>
            <Button size="xs" variant="outline" onClick={() => current.controller.abort()}>
              Cancel
            </Button>
          </div>
        ) : canGet && !isInstalled ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {current !== null && "failed" in current ? (
              <p className="text-destructive">{current.failed}</p>
            ) : (
              <span />
            )}
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || pulling}
              onClick={() => void getTag(model.tag)}
            >
              <DownloadIcon className="size-3" aria-hidden />
              Get {model.name}
            </Button>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="grid gap-4">
      <section className="grid gap-2" aria-labelledby="local-model-suggestions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="local-model-suggestions" className="text-sm font-medium">
            Models that fit {computerLabel}
          </h3>
          {ollama === undefined ? (
            <Button
              size="xs"
              variant="outline"
              render={<a href={OLLAMA_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
            >
              Install Ollama
              <ExternalLinkIcon className="size-3" aria-hidden />
            </Button>
          ) : null}
        </div>
        {ollama === undefined ? (
          <p className="text-xs text-muted-foreground">
            Install Ollama on {computerLabel} to run one of these, then look again.
          </p>
        ) : null}
        {tieredSuggestions.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            None of the models Alstead Workshop suggests fit {computerLabel}.
          </p>
        ) : (
          <div className="grid gap-3">
            {tieredSuggestions.map((group) => (
              <div key={group.tier} data-slot={`tier-group-${group.tier}`} className="grid gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    {group.tier === "sweet_spot" ? (
                      <SparklesIcon className="size-3 text-foreground" aria-hidden />
                    ) : null}
                    {group.meta.title}
                  </span>
                  <span className="text-2xs text-muted-foreground">{group.meta.subtitle}</span>
                </div>
                <ul className="grid gap-2">{group.items.map(renderSuggestionCard)}</ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {abliteratedSuggestions.length > 0 ? (
        <section
          data-slot="abliterated-models-section"
          className="grid gap-2 rounded-lg border border-border bg-muted/15 p-3"
          aria-labelledby="abliterated-models-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 id="abliterated-models-heading" className="text-xs font-medium text-foreground">
              Abliterated / Uncensored models
            </h4>
            <Button size="xs" variant="ghost" onClick={() => setShowAbliterated((prev) => !prev)}>
              {showAbliterated ? "Hide" : `Show (${abliteratedSuggestions.length})`}
            </Button>
          </div>
          <p
            data-slot="abliterated-disclaimer"
            className="flex items-start gap-1.5 text-2xs leading-relaxed text-muted-foreground"
          >
            <AlertTriangleIcon className="mt-0.5 size-3 shrink-0 text-warning-foreground" />
            <span>{ABLITERATED_ACCURACY_DISCLAIMER}</span>
          </p>
          {showAbliterated ? (
            <ul className="grid gap-2">{abliteratedSuggestions.map(renderSuggestionCard)}</ul>
          ) : null}
        </section>
      ) : null}

      <section
        data-slot="trending-models-section"
        className="grid gap-2 rounded-lg border border-border bg-muted/15 p-3"
        aria-labelledby="trending-models-heading"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <FlameIcon className="size-3.5 text-muted-foreground" aria-hidden />
            <h4 id="trending-models-heading" className="text-xs font-medium text-foreground">
              Popular right now
            </h4>
          </div>
          <div className="flex items-center gap-1.5">
            {trendingEnabled ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={
                  trendingTogglePending || (!canWriteSettings && !testOverrides?.onToggleTrending)
                }
                onClick={() => void handleToggleTrending(false)}
              >
                Turn off
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                disabled={
                  trendingTogglePending || (!canWriteSettings && !testOverrides?.onToggleTrending)
                }
                onClick={() => void handleToggleTrending(true)}
              >
                Turn on
              </Button>
            )}
          </div>
        </div>
        <p
          data-slot="trending-privacy-banner"
          className="flex items-start gap-1.5 text-2xs text-muted-foreground"
        >
          <ShieldCheckIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span>
            Public trending lists from Hugging Face &amp; Ollama — zero prompts, search terms,
            cookies, or computer identifiers are sent.
          </span>
        </p>

        {!trendingEnabled ? (
          <p className="text-xs text-muted-foreground">
            Popular right now is turned off. No outbound trending requests are made.
          </p>
        ) : trendingLoading && trending === null ? (
          <p className="text-xs text-muted-foreground">Loading popular models…</p>
        ) : trending?.error ? (
          <p className="text-xs text-muted-foreground">{trending.error}</p>
        ) : (trending?.models.length ?? 0) === 0 ? (
          <p className="text-xs text-muted-foreground">No trending models returned right now.</p>
        ) : (
          <ul className="grid gap-2">
            {trending!.models.slice(0, 6).map((model: PopularTrendingModel) => {
              const tokLabel = formatTokPerSecRange(model.estimatedTokPerSec);
              const downloads = formatMonthlyDownloads(model.downloadsMonthly);
              const isInstalled = installedTags?.has(model.tag) ?? false;
              const current = pull?.tag === model.tag ? pull : null;
              return (
                <li
                  key={model.id}
                  className="grid gap-1 rounded-lg border border-input bg-background/60 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{model.name}</span>
                      <span className="font-mono text-2xs text-muted-foreground">{model.tag}</span>
                      {model.fit ? (
                        <Badge variant={FIT_BADGE_VARIANT[model.fit]} size="sm">
                          {FIT_BADGE_LABEL[model.fit]}
                        </Badge>
                      ) : null}
                      {tokLabel ? (
                        <Badge variant="outline" size="sm">
                          <span className="tabular-nums">{tokLabel}</span>
                        </Badge>
                      ) : null}
                      {model.modalityTags.map((tag) => (
                        <Badge key={tag} variant="secondary" size="sm">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                    {canGet && !isInstalled && !(current !== null && "controller" in current) ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={disabled || pulling || model.fit === "too_big"}
                        onClick={() => void getTag(model.tag)}
                      >
                        <DownloadIcon className="size-3" aria-hidden />
                        Get
                      </Button>
                    ) : isInstalled ? (
                      <Badge variant="info" size="sm">
                        Installed
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                    <span>by {model.author}</span>
                    {downloads ? <span>· {downloads}</span> : null}
                    {model.sizeBytesEstimate ? (
                      <span>· ~{formatDownloadSize(model.sizeBytesEstimate)}</span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export type { CatalogModel };
