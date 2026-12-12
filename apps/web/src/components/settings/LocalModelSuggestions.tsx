import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  InferenceDiscoveredServer,
  InferenceModelPullProgress,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CATALOG_CONTEXT_TOKENS,
  type CatalogModel,
  suggestLocalModels,
} from "@t3tools/client-runtime/state/local-model-catalog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { DownloadIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { computerHardwareAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ModelFitLabel } from "./ModelFitBadge";
import { describeModelFit, formatDownloadSize, formatMemory } from "./modelFit.logic";

const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";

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

/**
 * "Models that fit <computer>": catalog models for a computer with no model server serving
 * anything yet, best fit first. With Ollama running there, "Get" downloads one through it; without
 * Ollama, a link to install it. Nothing is downloaded or sent until the user clicks.
 */
export function LocalModelSuggestions({
  environmentId,
  computerLabel,
  ollama,
  disabled,
  onPullingChange,
  onPulled,
}: {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  /** Ollama found on the computer, which can download a model. */
  readonly ollama: InferenceDiscoveredServer | undefined;
  readonly disabled: boolean;
  /** Whether a download runs, so the dialog keeps this section on screen until it ends. */
  readonly onPullingChange: (pulling: boolean) => void;
  /** Called once Ollama has the model, with the Ollama server and the model's id there. */
  readonly onPulled: (baseUrl: string, modelId: string) => void;
}) {
  const hardware = AsyncResult.getOrElse(
    useAtomValue(computerHardwareAtom(environmentId)),
    () => null,
  );
  const pullSupported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .inferenceModelPull === true;
  const mayPull = useAtomValue(serverEnvironment.pullInferenceModel.permissionAtom(environmentId));
  const pullModel = useAtomCommand(serverEnvironment.pullInferenceModel, { reportFailure: false });
  const [pull, setPull] = useState<Pull | null>(null);

  const pulling = pull !== null && "controller" in pull;
  useEffect(() => onPullingChange(pulling), [onPullingChange, pulling]);
  // Closing the dialog stops a download in progress.
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  if (hardware === null) return null;
  const suggestions = suggestLocalModels(hardware);
  const canGet = ollama !== undefined && pullSupported && mayPull;

  const get = async (model: CatalogModel) => {
    if (ollama === undefined) return;
    const controller = new AbortController();
    running.current = controller;
    setPull({ tag: model.tag, controller, progress: null });
    const result = await pullModel({
      environmentId,
      input: {
        payload: { baseUrl: ollama.baseUrl, model: model.tag },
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
        tag: model.tag,
        failed: error instanceof Error ? error.message : "The download failed.",
      });
      return;
    }
    setPull(null);
    if (result.value === "done") {
      // Ollama lists an untagged model under `:latest`.
      onPulled(ollama.baseUrl, model.tag.includes(":") ? model.tag : `${model.tag}:latest`);
    }
  };

  return (
    <section className="grid gap-2" aria-labelledby="local-model-suggestions">
      <h3 id="local-model-suggestions" className="text-sm font-medium">
        Models that fit {computerLabel}
      </h3>
      {ollama === undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Install Ollama on {computerLabel} to run one of these, then look again.
          </p>
          <Button
            size="xs"
            variant="outline"
            render={<a href={OLLAMA_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
          >
            Install Ollama
            <ExternalLinkIcon className="size-3" aria-hidden />
          </Button>
        </div>
      ) : null}
      {suggestions.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          None of the models Alstead Workshop suggests fit {computerLabel}.
        </p>
      ) : (
        <ul className="grid gap-2">
          {suggestions.map(({ model, estimate }) => {
            const current = pull?.tag === model.tag ? pull : null;
            const lowOnDisk =
              hardware.freeDiskBytes !== undefined && hardware.freeDiskBytes < model.downloadBytes;
            return (
              <li
                key={model.tag}
                className="grid gap-1.5 rounded-lg border border-input bg-muted/25 px-3 py-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{model.name}</span>
                  <span className="font-mono text-muted-foreground">{model.tag}</span>
                  <ModelFitLabel
                    estimate={estimate}
                    description={describeModelFit(estimate, hardware)}
                  />
                </div>
                <p className="text-muted-foreground">{model.note}</p>
                <p className="text-muted-foreground">
                  {formatDownloadSize(model.downloadBytes)} download · needs about{" "}
                  {formatMemory(estimate.neededBytes)} of memory at{" "}
                  {Math.min(CATALOG_CONTEXT_TOKENS, model.contextWindow) / 1024}K context
                </p>
                {lowOnDisk && hardware.freeDiskBytes !== undefined ? (
                  <p className="text-warning">
                    Only {formatDownloadSize(hardware.freeDiskBytes)} is free on the disk that holds
                    Alstead Workshop's data.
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
                ) : canGet ? (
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
                      onClick={() => void get(model)}
                    >
                      <DownloadIcon className="size-3" aria-hidden />
                      Get {model.name}
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
