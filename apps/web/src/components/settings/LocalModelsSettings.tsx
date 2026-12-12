import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type LocalModelCheckResult,
  type LocalModelEntry,
  type LocalModelFit,
  type LocalModelPullState,
  type LocalModelsScanResult,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { CheckIcon, XIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ModelServersSettings, type InferenceSettingsRequest } from "./InferenceSettings";
import { LocalModelBenchmarkPanel } from "./LocalModelBenchmarkPanel";
import { canSetUpLocalModels } from "./localModelSetup.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useLocalModelAccessByComputer } from "./useLocalModelAccess";

const GB = 1024 ** 3;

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

/**
 * Settings → Local models: what this computer can run, installing a model through Ollama, and
 * below that the model servers agents are linked to (Use a local model, Add server).
 */
export function LocalModelsSettingsPanel({
  request = null,
  onRequestHandled,
}: {
  /** Opens Use a local model or Find server, as links from the command palette and composer do. */
  readonly request?: InferenceSettingsRequest | null;
  readonly onRequestHandled?: () => void;
}) {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const scan = useEnvironmentQuery(
    environmentId === null || !canRead
      ? null
      : serverEnvironment.localModelsScan({ environmentId, input: {} }),
  );
  const pulls = useEnvironmentQuery(
    environmentId === null || !canRead
      ? null
      : serverEnvironment.localModelsPullStatus({ environmentId, input: {} }),
  );
  const startPull = useAtomCommand(serverEnvironment.localModelsPull, { reportFailure: false });
  const runCheck = useAtomCommand(serverEnvironment.localModelsCheck, { reportFailure: false });

  // An installed model does nothing until an agent is linked to it. Use a local model, further
  // down this page, does that in one step, so installed models link straight to it.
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
  const [checking, setChecking] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, LocalModelCheckResult>>({});

  const pullByTag = new Map<string, LocalModelPullState>(
    (pulls.data?.pulls ?? []).map((pull) => [pull.tag, pull]),
  );
  const anyPulling = (pulls.data?.pulls ?? []).some((pull) => pull.status === "pulling");

  // Poll only while a download is running; a finished download rescans so "Installed" updates.
  const refreshPulls = pulls.refresh;
  const refreshScan = scan.refresh;
  const wasPulling = useRef(false);
  useEffect(() => {
    if (!anyPulling) return;
    const id = setInterval(refreshPulls, 1500);
    return () => clearInterval(id);
  }, [anyPulling, refreshPulls]);
  useEffect(() => {
    if (wasPulling.current && !anyPulling) refreshScan();
    wasPulling.current = anyPulling;
  }, [anyPulling, refreshScan]);

  const install = useCallback(
    async (tag: string) => {
      if (environmentId === null) return;
      setActionError(null);
      const result = await startPull({ environmentId, input: { tag } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(errorText(result, `Couldn't start downloading ${tag}.`));
      }
      refreshPulls();
    },
    [environmentId, refreshPulls, startPull],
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

  const data = scan.data;
  const recommended = data?.models.find((model) => model.recommended) ?? null;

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
                  : "Not running. Install it from ollama.com and open it, then scan again."
              }
              status={
                <Badge variant={data.ollama.status === "running" ? "success" : "warning"}>
                  {data.ollama.status === "running" ? "Running" : "Not running"}
                </Badge>
              }
            />
            <SettingsRow
              title="LM Studio"
              description={
                data.lmStudio.status === "running"
                  ? "Its local server is running."
                  : "Its local server isn't running. Optional."
              }
            />
          </>
        )}
      </SettingsSection>

      <LocalModelBenchmarkPanel environmentId={environmentId} canOperate={canOperate} />

      {recommended ? (
        <SettingsSection title="Best pick for this computer">
          <ModelRow
            model={recommended}
            pull={pullByTag.get(recommended.tag)}
            check={checks[recommended.tag]}
            checking={checking === recommended.tag}
            canOperate={canOperate}
            ollamaRunning={data?.ollama.status === "running"}
            onInstall={install}
            onCheck={check}
            onUseInChat={useInChat}
          />
        </SettingsSection>
      ) : null}

      {actionError ? (
        <SettingsSection title="Problem" hideTitle>
          <SettingsRow title="That didn't work" description={actionError} />
        </SettingsSection>
      ) : null}

      {data ? (
        <SettingsSection title="All models">
          {data.models
            .filter((model) => !model.recommended)
            .map((model) => (
              <ModelRow
                key={model.tag}
                model={model}
                pull={pullByTag.get(model.tag)}
                check={checks[model.tag]}
                checking={checking === model.tag}
                canOperate={canOperate}
                ollamaRunning={data.ollama.status === "running"}
                onInstall={install}
                onCheck={check}
                onUseInChat={useInChat}
              />
            ))}
        </SettingsSection>
      ) : null}

      <ModelServersSettings request={request} {...(onRequestHandled ? { onRequestHandled } : {})} />
    </SettingsPageContainer>
  );
}

function ModelRow({
  model,
  pull,
  check,
  checking,
  canOperate,
  ollamaRunning,
  onInstall,
  onCheck,
  onUseInChat,
}: {
  model: LocalModelEntry;
  pull: LocalModelPullState | undefined;
  check: LocalModelCheckResult | undefined;
  checking: boolean;
  canOperate: boolean;
  ollamaRunning: boolean;
  onInstall: (tag: string) => void;
  onCheck: (tag: string) => void;
  /** Opens Use a local model for this computer; absent when this connection can't set one up. */
  onUseInChat: (() => void) | undefined;
}) {
  const pulling = pull?.status === "pulling";
  const percent =
    pulling && pull.totalBytes > 0
      ? Math.floor((pull.completedBytes / pull.totalBytes) * 100)
      : null;
  const facts = [
    `${model.maker}`,
    `${formatGb(model.downloadBytes)} download`,
    `${Math.round(model.contextTokens / 1000)}K context`,
    model.toolCalling ? "uses tools" : "no tool use",
    ...(model.vision ? ["reads images"] : []),
  ].join(" · ");

  const control = model.installed ? (
    <span className="flex items-center gap-2">
      <Button
        size="compact"
        variant="outline"
        disabled={!canOperate || !ollamaRunning || checking}
        onClick={() => onCheck(model.tag)}
      >
        {checking ? "Checking…" : "Check"}
      </Button>
      {onUseInChat ? (
        <Button size="compact" variant="outline" disabled={!ollamaRunning} onClick={onUseInChat}>
          Use in a chat
        </Button>
      ) : null}
    </span>
  ) : (
    <Button
      size="compact"
      variant={model.recommended ? "default" : "outline"}
      disabled={!canOperate || !ollamaRunning || pulling || model.fit === "too_big"}
      onClick={() => onInstall(model.tag)}
    >
      {pulling ? (percent === null ? "Starting…" : `${percent}%`) : "Install"}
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
          {model.installed ? <Badge variant="info">Installed</Badge> : null}
        </span>
      }
      description={
        <span className="flex flex-col gap-1">
          <span>{model.summary}</span>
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
