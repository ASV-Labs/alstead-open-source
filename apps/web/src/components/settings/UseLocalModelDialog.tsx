import type {
  ComputerHardware,
  EnvironmentId,
  InferenceDiscoveredServer,
  InferenceDiscoveryResult,
  InferenceModelPullProgress,
  ModelSelection,
  ProviderDriverKind,
  ServerProvider,
} from "@alstead/contracts";
import { AuthSettingsWriteScope } from "@alstead/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  estimateTokensPerSecond,
  LOCAL_MODEL_CATALOG,
} from "@alstead/client-runtime/state/local-model-catalog";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { CheckIcon, DownloadIcon, SearchIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { computerHardwareAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { formatTokPerSecRange, LocalModelSuggestions } from "./LocalModelSuggestions";
import { ModelFitBadge } from "./ModelFitBadge";
import { formatDownloadSize } from "./modelFit.logic";
import {
  describeInferenceModelContext,
  inferenceServerDisplayName,
} from "./InferenceSettings.logic";
import {
  localModelAgents,
  localModelDefaultOffer,
  localModelSetupWrite,
  planLocalModelSetup,
  type LocalModelSetupPlan,
} from "./localModelSetup.logic";

const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

export const CLIENT_OLLAMA_TAG_REGEX =
  /^(?!.{161})(?!.*\.\.)(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/){0,4}[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,60})?$/;

export function estimateTagThroughput(
  tag: string,
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus"> | null,
): string | null {
  if (hardware === null) return null;
  const trimmed = tag.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/:latest$/i, "");
  const match = LOCAL_MODEL_CATALOG.find(
    (entry) => entry.tag === trimmed || entry.tag === normalized,
  );
  if (match) {
    return formatTokPerSecRange(estimateTokensPerSecond(match, hardware));
  }
  const paramMatch = /(?:^|[-_/:])(\d+(?:\.\d+)?)\s*[bB](?:$|[-_/:])/i.exec(trimmed);
  if (!paramMatch) return null;
  const paramsB = Number(paramMatch[1]);
  if (!Number.isFinite(paramsB) || paramsB <= 0) return null;
  const approxBytes = Math.round(paramsB * 0.62 * 1_000_000_000);
  return formatTokPerSecRange(
    estimateTokensPerSecond(
      { downloadBytes: approxBytes, activeParamsB: paramsB, totalParamsB: paramsB },
      hardware,
    ),
  );
}

type Search =
  | { readonly status: "searching" }
  | { readonly status: "done"; readonly result: InferenceDiscoveryResult }
  | { readonly status: "failed"; readonly message: string };

type Progress =
  | { readonly step: "choose" }
  | { readonly step: "saving" }
  | {
      readonly step: "saved";
      readonly plan: LocalModelSetupPlan;
      readonly modelId: string;
      readonly agentLabel: string | null;
      readonly madeDefault: boolean;
      /** The default the setup replaced, which the saved step can put back. */
      readonly replaced: ModelSelection | null;
    }
  | { readonly step: "failed"; readonly message: string };

type Selection = { readonly baseUrl: string; readonly modelId: string };

const failureMessage = (
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};

const searchFrom = (result: AtomCommandResult<InferenceDiscoveryResult, unknown>): Search =>
  result._tag === "Failure"
    ? { status: "failed", message: failureMessage(result, "The search failed.") }
    : { status: "done", result: result.value };

/** The server already registered comes first, so opening the dialog again suggests no change. */
function defaultSelection(servers: ReadonlyArray<InferenceDiscoveredServer>): Selection | null {
  const listing = servers.filter((server) => server.models.length > 0);
  const pick = listing.find((server) => server.registeredServerId !== undefined) ?? listing[0];
  const model = pick?.models[0];
  return pick === undefined || model === undefined
    ? null
    : { baseUrl: pick.baseUrl, modelId: model.id };
}

/**
 * Finds model servers on one computer and sets one up in a single settings write: register the
 * server, link an agent to it, and, if chosen, make its model the default for new threads.
 */
export function UseLocalModelDialog({
  environmentId,
  computerLabel,
  onAddServer,
  onClose,
  testDiscoverResult,
  testPullTag,
}: {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  /** Opens Add server for an address, for a server that lists its models only with a key. */
  readonly onAddServer: (baseUrl: string) => void;
  readonly onClose: () => void;
  /** Optional injected discovery result for unit testing. */
  readonly testDiscoverResult?: InferenceDiscoveryResult;
  /** Optional injected pull handler for unit testing custom/abliterated/trending pulls. */
  readonly testPullTag?: (baseUrl: string, tag: string) => Promise<void>;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const hardware = AsyncResult.getOrElse(
    useAtomValue(computerHardwareAtom(environmentId)),
    () => null,
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? NO_PROVIDERS;
  const canSetDefault = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const pullSupported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .inferenceModelPull === true;
  const mayPull = useAtomValue(serverEnvironment.pullInferenceModel.permissionAtom(environmentId));
  const discover = useAtomCommand(serverEnvironment.discoverInferenceServers, {
    reportFailure: false,
  });
  const pullModel = useAtomCommand(serverEnvironment.pullInferenceModel, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const [search, setSearch] = useState<Search>(
    testDiscoverResult !== undefined
      ? { status: "done", result: testDiscoverResult }
      : { status: "searching" },
  );
  const [chosen, setChosen] = useState<Selection | null>(null);
  const [driver, setDriver] = useState<ProviderDriverKind | null>(null);
  // Null until the user ticks or unticks the box; the offer decides until then.
  const [makeDefaultChoice, setMakeDefault] = useState<boolean | null>(null);
  const [progress, setProgress] = useState<Progress>({ step: "choose" });
  // A model downloading through Ollama; searching again then would end the download.
  const [pulling, setPulling] = useState(false);
  const [customTag, setCustomTag] = useState("");
  const [customPullState, setCustomPullState] = useState<
    | { readonly status: "idle" }
    | { readonly status: "pulling"; readonly progress: InferenceModelPullProgress | null }
    | { readonly status: "failed"; readonly message: string }
  >({ status: "idle" });
  const customPullController = useRef<AbortController | null>(null);
  useEffect(() => () => customPullController.current?.abort(), []);

  const runSearch = async () => {
    if (testDiscoverResult !== undefined) {
      setSearch({ status: "done", result: testDiscoverResult });
      return;
    }
    setSearch({ status: "searching" });
    setSearch(searchFrom(await discover({ environmentId, input: {} })));
  };
  // Searches once when the dialog opens; "Look again" searches on request.
  useEffect(() => {
    if (testDiscoverResult !== undefined) {
      setSearch({ status: "done", result: testDiscoverResult });
      return;
    }
    let active = true;
    void discover({ environmentId, input: {} }).then((result) => {
      if (active) setSearch(searchFrom(result));
    });
    return () => {
      active = false;
    };
  }, [discover, environmentId, testDiscoverResult]);

  const servers = search.status === "done" ? search.result.servers : [];
  const installedTags = useMemo(
    () => new Set(servers.flatMap((server) => server.models.map((m) => m.id))),
    [servers],
  );
  // Nothing serves a model yet: suggest some, and download one through Ollama if it runs here.
  const suggesting =
    search.status === "done" && !servers.some((server) => server.models.length > 0);
  const ollama = servers.find((server) => server.engine === "Ollama" && server.needsKey !== true);
  const trimmedCustomTag = customTag.trim();
  const customTagValid =
    trimmedCustomTag.length > 0 && CLIENT_OLLAMA_TAG_REGEX.test(trimmedCustomTag);
  const customTagTokEstimate = estimateTagThroughput(trimmedCustomTag, hardware);
  const canCustomPull =
    ollama !== undefined && (testPullTag !== undefined || (pullSupported && mayPull));

  const handlePullCustomTag = async () => {
    if (ollama === undefined || !customTagValid) return;
    setPulling(true);
    setCustomPullState({ status: "pulling", progress: null });
    try {
      if (testPullTag !== undefined) {
        await testPullTag(ollama.baseUrl, trimmedCustomTag);
        setCustomPullState({ status: "idle" });
        setChosen({ baseUrl: ollama.baseUrl, modelId: trimmedCustomTag });
        setCustomTag("");
        return;
      }
      const controller = new AbortController();
      customPullController.current = controller;
      const result = await pullModel({
        environmentId,
        input: {
          payload: { baseUrl: ollama.baseUrl, model: trimmedCustomTag },
          onValue: (prog) =>
            setCustomPullState((cur) =>
              cur.status === "pulling" ? { status: "pulling", progress: prog } : cur,
            ),
          signal: controller.signal,
        },
      });
      if (customPullController.current === controller) {
        customPullController.current = null;
      }
      if (result._tag === "Failure") {
        setCustomPullState({
          status: "failed",
          message: failureMessage(result, `Could not pull ${trimmedCustomTag}.`),
        });
        return;
      }
      setCustomPullState({ status: "idle" });
      if (result.value === "done") {
        const resolvedId = trimmedCustomTag.includes(":")
          ? trimmedCustomTag
          : `${trimmedCustomTag}:latest`;
        setChosen({ baseUrl: ollama.baseUrl, modelId: resolvedId });
        setCustomTag("");
        void runSearch();
      }
    } finally {
      setPulling(false);
    }
  };
  const selection =
    chosen !== null &&
    servers.some(
      (server) =>
        server.baseUrl === chosen.baseUrl &&
        server.models.some((model) => model.id === chosen.modelId),
    )
      ? chosen
      : defaultSelection(servers);
  const selectedServer = servers.find((server) => server.baseUrl === selection?.baseUrl);
  const agents =
    selectedServer === undefined ? [] : localModelAgents(selectedServer, providers, computerLabel);
  const usable = agents.filter((agent) => agent.unavailableReason === undefined);
  const agent = usable.find((candidate) => candidate.driver === driver) ?? usable[0] ?? null;
  const plan =
    selectedServer === undefined || selection === null
      ? null
      : planLocalModelSetup({
          settings,
          server: selectedServer,
          modelId: selection.modelId,
          agent,
        });
  const defaultOffer = localModelDefaultOffer(settings.defaultModelSelection, plan?.link ?? null);
  const setsDefault =
    (makeDefaultChoice ?? defaultOffer.ticked) &&
    canSetDefault &&
    plan !== null &&
    plan.link !== null;

  const connect = async () => {
    if (plan === null || selection === null) return;
    const write = localModelSetupWrite(plan, setsDefault);
    if (write !== null) {
      setProgress({ step: "saving" });
      const saved = await save({ environmentId, input: write });
      if (saved._tag === "Failure") {
        setProgress({
          step: "failed",
          message: failureMessage(saved, "The settings update failed."),
        });
        return;
      }
    }
    setProgress({
      step: "saved",
      plan,
      modelId: selection.modelId,
      agentLabel: agent?.label ?? null,
      madeDefault: setsDefault,
      replaced: setsDefault ? defaultOffer.replaces : null,
    });
  };

  const putBack = async (replaced: ModelSelection) => {
    const saved = await save({
      environmentId,
      input: { patch: { defaultModelSelection: replaced } },
    });
    if (saved._tag === "Failure") {
      return failureMessage(saved, "The settings update failed.");
    }
    setProgress((current) =>
      current.step === "saved" ? { ...current, madeDefault: false, replaced: null } : current,
    );
    return null;
  };

  const saving = progress.step === "saving";
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Use a local model</DialogTitle>
          <DialogDescription>
            Finds model servers running on {computerLabel}, such as Ollama, LM Studio, llama.cpp,
            vLLM or SGLang, and links an agent to the one you pick.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {progress.step === "saved" ? (
            <LocalModelSaved
              environmentId={environmentId}
              computerLabel={computerLabel}
              plan={progress.plan}
              modelId={progress.modelId}
              agentLabel={progress.agentLabel}
              madeDefault={progress.madeDefault}
              replaced={progress.replaced}
              onPutBack={putBack}
            />
          ) : (
            <div className="grid gap-5">
              {progress.step === "failed" ? (
                <Alert variant="error">
                  <AlertTitle>Nothing was saved</AlertTitle>
                  <AlertDescription>{progress.message}</AlertDescription>
                </Alert>
              ) : null}
              <section className="grid gap-2" aria-labelledby="local-model-servers">
                <div className="flex items-center justify-between gap-2">
                  <h3 id="local-model-servers" className="text-sm font-medium">
                    Model servers on {computerLabel}
                  </h3>
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={search.status === "searching" || saving || pulling}
                    onClick={() => void runSearch()}
                  >
                    <SearchIcon className="size-3" aria-hidden />
                    Look again
                  </Button>
                </div>
                {search.status === "searching" ? (
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner size="md" />
                    Looking for model servers on {computerLabel}…
                  </p>
                ) : search.status === "failed" ? (
                  <p className="text-sm text-destructive">{search.message}</p>
                ) : servers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No model server answered on {computerLabel}
                    {search.result.searchedListeningPorts ? "" : " at the usual ports"}. Start one
                    and look again, or close this and use Add server for one at another address.
                  </p>
                ) : (
                  <RadioGroup
                    aria-labelledby="local-model-servers"
                    disabled={saving}
                    value={
                      selection === null
                        ? ""
                        : JSON.stringify([selection.baseUrl, selection.modelId])
                    }
                    onValueChange={(value) => {
                      const [baseUrl, modelId] = JSON.parse(String(value)) as [string, string];
                      setChosen({ baseUrl, modelId });
                    }}
                  >
                    {servers.map((server) => (
                      <DiscoveredServerOption
                        key={server.baseUrl}
                        environmentId={environmentId}
                        hardware={hardware}
                        server={server}
                        registeredName={
                          server.registeredServerId === undefined
                            ? undefined
                            : inferenceServerDisplayName(
                                server.registeredServerId,
                                settings.inferenceServers[server.registeredServerId],
                              )
                        }
                        onAddServer={() => onAddServer(server.baseUrl)}
                      />
                    ))}
                  </RadioGroup>
                )}
              </section>
              {suggesting ? (
                <LocalModelSuggestions
                  environmentId={environmentId}
                  computerLabel={computerLabel}
                  ollama={ollama}
                  disabled={saving}
                  installedTags={installedTags}
                  onPullingChange={setPulling}
                  onPulled={(baseUrl, modelId) => {
                    // Setup carries on as usual with the new model chosen once the search lists it.
                    setChosen({ baseUrl, modelId });
                    void runSearch();
                  }}
                />
              ) : null}
              {canCustomPull ? (
                <section
                  data-slot="custom-tag-pull-section"
                  className="grid gap-2 rounded-lg border border-input bg-muted/20 p-3"
                  aria-labelledby="custom-tag-pull-heading"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3
                      id="custom-tag-pull-heading"
                      className="text-xs font-medium text-foreground"
                    >
                      Pull a custom, trending, or abliterated tag
                    </h3>
                    {customTagTokEstimate ? (
                      <Badge variant="outline" size="sm">
                        <span className="tabular-nums">Est. {customTagTokEstimate}</span>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label="Model tag to pull"
                      placeholder="e.g. hf.co/Org/Model:Quant or owner/model:tag"
                      value={customTag}
                      disabled={saving || pulling}
                      onChange={(e) => {
                        setCustomTag(e.target.value);
                        if (customPullState.status === "failed") {
                          setCustomPullState({ status: "idle" });
                        }
                      }}
                      size="compact"
                      font="mono"
                      className="min-w-0 flex-1"
                    />
                    {customPullState.status === "pulling" ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => customPullController.current?.abort()}
                      >
                        Cancel
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={saving || pulling || !customTagValid}
                        onClick={() => void handlePullCustomTag()}
                      >
                        <DownloadIcon className="size-3" aria-hidden />
                        Pull tag
                      </Button>
                    )}
                  </div>
                  {trimmedCustomTag.length > 0 && !customTagValid ? (
                    <p className="text-2xs text-destructive-foreground">
                      Use a valid registry/owner/model:tag without spaces, URLs, or "..".
                    </p>
                  ) : null}
                  {customPullState.status === "pulling" ? (
                    <p className="text-2xs text-muted-foreground tabular-nums">
                      {customPullState.progress?.totalBytes !== undefined &&
                      customPullState.progress.completedBytes !== undefined
                        ? `Downloading ${formatDownloadSize(customPullState.progress.completedBytes)} of ${formatDownloadSize(customPullState.progress.totalBytes)}`
                        : (customPullState.progress?.status ?? "Starting download…")}
                    </p>
                  ) : null}
                  {customPullState.status === "failed" ? (
                    <p className="text-2xs text-destructive-foreground">
                      {customPullState.message}
                    </p>
                  ) : null}
                </section>
              ) : null}
              {selectedServer !== undefined ? (
                <section className="grid gap-2" aria-labelledby="local-model-agent">
                  <h3 id="local-model-agent" className="text-sm font-medium">
                    Agent
                  </h3>
                  <RadioGroup
                    aria-labelledby="local-model-agent"
                    disabled={saving}
                    value={agent?.driver ?? ""}
                    onValueChange={(value) => setDriver(value as ProviderDriverKind)}
                  >
                    {agents.map((candidate) => (
                      <label
                        key={candidate.driver}
                        className="flex cursor-pointer items-start gap-3 rounded-lg border border-input bg-muted/25 px-3 py-2.5 has-data-disabled:cursor-default"
                      >
                        <Radio
                          className="mt-0.5"
                          value={candidate.driver}
                          disabled={candidate.unavailableReason !== undefined}
                        />
                        <span className="min-w-0">
                          <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                            {candidate.label}
                            {candidate.experimental ? (
                              <Badge variant="outline" size="sm">
                                Experimental
                              </Badge>
                            ) : null}
                          </span>
                          {candidate.unavailableReason !== undefined ? (
                            <span className="block text-xs leading-snug text-muted-foreground">
                              {candidate.unavailableReason}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                  {agent === null ? (
                    <p className="text-xs text-muted-foreground">
                      No agent here can use this server, so only the server is added. Install or
                      turn on Pi or OpenCode in Settings → Providers to link one later.
                    </p>
                  ) : null}
                </section>
              ) : null}
              {plan !== null && plan.link !== null ? (
                <label className="flex cursor-pointer items-start gap-3 has-data-disabled:cursor-default">
                  <Checkbox
                    className="mt-0.5"
                    checked={setsDefault}
                    disabled={!canSetDefault || saving}
                    onCheckedChange={(checked) => setMakeDefault(checked === true)}
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-foreground">
                      Make {selection?.modelId} the default for new threads on {computerLabel}
                    </span>
                    {canSetDefault && defaultOffer.replaces !== null ? (
                      <span className="block text-xs leading-snug text-muted-foreground">
                        Replaces {defaultOffer.replaces.model}, the current default.
                      </span>
                    ) : null}
                    {!canSetDefault ? (
                      <span className="block text-xs leading-snug text-muted-foreground">
                        This connection can't change settings on {computerLabel}; pick the model in
                        the model picker instead.
                      </span>
                    ) : null}
                  </span>
                </label>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {progress.step === "saved" ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button variant="outline" disabled={saving} onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={saving || plan === null} onClick={() => void connect()}>
                {saving ? <Spinner /> : null}
                {plan?.link === null ? "Add this server" : "Use this model"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DiscoveredServerOption({
  environmentId,
  hardware,
  server,
  registeredName,
  onAddServer,
}: {
  readonly environmentId: EnvironmentId;
  readonly hardware: ComputerHardware | null;
  readonly server: InferenceDiscoveredServer;
  readonly registeredName: string | undefined;
  readonly onAddServer: () => void;
}) {
  return (
    <div className="grid gap-2 rounded-lg border border-input bg-muted/25 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {server.engine ? (
          <span className="font-medium text-foreground">{server.engine}</span>
        ) : null}
        <span className="font-mono">{server.baseUrl}</span>
        {registeredName === undefined ? null : (
          <Badge variant="outline" size="sm">
            Added as {registeredName}
          </Badge>
        )}
      </div>
      {server.needsKey === true ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">It lists its models only with an API key.</p>
          {registeredName === undefined ? (
            <Button size="xs" variant="outline" onClick={onAddServer}>
              Add with a key
            </Button>
          ) : null}
        </div>
      ) : server.models.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          It serves no models yet. Load or download one, then look again.
        </p>
      ) : (
        server.models.map((model) => {
          const context = describeInferenceModelContext(model);
          const tokEstimate = estimateTagThroughput(model.id, hardware);
          return (
            <label key={model.id} className="flex cursor-pointer items-center gap-3 text-xs">
              <Radio value={JSON.stringify([server.baseUrl, model.id])} />
              <span className="min-w-0 wrap-anywhere font-mono text-foreground">{model.id}</span>
              {context ? <span className="text-muted-foreground">{context}</span> : null}
              {tokEstimate ? (
                <Badge variant="outline" size="sm">
                  <span className="tabular-nums">{tokEstimate}</span>
                </Badge>
              ) : null}
              {/* Discovery only searches the computer's own loopback. */}
              <ModelFitBadge
                environmentId={environmentId}
                model={model}
                engine={server.engine}
                onThisComputer
              />
            </label>
          );
        })
      )}
    </div>
  );
}

/** What the setup saved, and whether the linked agent lists the model yet, as its status arrives. */
function LocalModelSaved({
  environmentId,
  computerLabel,
  plan,
  modelId,
  agentLabel,
  madeDefault,
  replaced,
  onPutBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  readonly plan: LocalModelSetupPlan;
  readonly modelId: string;
  readonly agentLabel: string | null;
  readonly madeDefault: boolean;
  readonly replaced: ModelSelection | null;
  /** Restores the replaced default; resolves to an error message, or null once saved. */
  readonly onPutBack: (replaced: ModelSelection) => Promise<string | null>;
}) {
  const [puttingBack, setPuttingBack] = useState(false);
  const [putBackError, setPutBackError] = useState<string | null>(null);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? NO_PROVIDERS;
  const link = plan.link;
  const listed =
    link !== null &&
    providers
      .find((provider) => provider.instanceId === link.instanceId)
      ?.models.some((model) => model.slug === link.modelSlug) === true;
  const lines = [
    `Model server: ${plan.serverName}`,
    ...(agentLabel === null ? [] : [`Agent: ${agentLabel}, linked to ${plan.serverName}`]),
    ...(madeDefault ? [`New threads on ${computerLabel} use ${modelId}`] : []),
  ];
  return (
    <div className="grid gap-3">
      <ul className="grid gap-1.5 text-sm">
        {lines.map((line) => (
          <li key={line} className="flex items-center gap-2">
            <CheckIcon className="size-4 shrink-0 text-success" aria-hidden />
            {line}
          </li>
        ))}
      </ul>
      {link !== null ? (
        <p className="text-xs text-muted-foreground">
          {listed
            ? `${agentLabel} lists ${modelId}.`
            : `${agentLabel} lists ${modelId} once ${computerLabel} has checked ${plan.serverName}; this can take a few seconds.`}
          {madeDefault ? null : " Pick it in the model picker to use it."}
        </p>
      ) : null}
      {replaced !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">New threads used {replaced.model} before.</p>
          <Button
            size="xs"
            variant="outline"
            disabled={puttingBack}
            onClick={() => {
              setPuttingBack(true);
              void onPutBack(replaced).then((error) => {
                setPuttingBack(false);
                setPutBackError(error);
              });
            }}
          >
            Put back {replaced.model}
          </Button>
        </div>
      ) : null}
      {putBackError !== null ? <p className="text-xs text-destructive">{putBackError}</p> : null}
    </div>
  );
}
