import type {
  EnvironmentId,
  InferenceServerConfig,
  InferenceServerId,
  InferenceServerSnapshot,
  InferenceServerStatus,
} from "@alstead/contracts";
import { INFERENCE_SERVER_STATUS_LABELS } from "@alstead/client-runtime/state/provider-instance-display";
import { useAtomValue } from "@effect/atom-react";
import { CpuIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { FindInferenceServerDialog } from "./FindInferenceServerDialog";
import { InferenceModelImages } from "./InferenceModelImages";
import { InferenceServerDialog } from "./InferenceServerDialog";
import { ModelFitBadge } from "./ModelFitBadge";
import {
  describeInferenceModelContext,
  describeInferenceServerFallback,
  describeInferenceServerLoad,
  describeInferenceServerCheckedAt,
  EMPTY_INFERENCE_SERVER_DRAFT,
  inferenceServerDisplayName,
  inferenceServerOffers,
  inferenceServerOriginHost,
  inferenceServerRemovalPatch,
  inferenceServerSnapshotSource,
  latestInferenceServerSnapshots,
  type InferenceServerDraft,
  type InferenceServerOffer,
  type InferenceServers,
  type InferenceServerSnapshotSource,
} from "./InferenceSettings.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  findServerRequestOutcome,
  isOnThisComputer,
  localModelSetupRequestOutcome,
} from "./localModelSetup.logic";
import { UseLocalModelDialog } from "./UseLocalModelDialog";

const STATUS_BADGE_VARIANTS = {
  checking: "outline",
  ready: "success",
  unreachable: "warning",
  error: "error",
} as const satisfies Record<InferenceServerStatus, string>;

const NO_SNAPSHOTS: ReadonlyArray<InferenceServerSnapshot> = [];

/** Clears a link's request for a dialog this computer or connection can't open. */
function useDropUnopenableRequest(
  requested: boolean,
  outcome: "open" | "wait" | "drop",
  onDropped: (() => void) | undefined,
) {
  useEffect(() => {
    if (requested && outcome === "drop") onDropped?.();
  }, [onDropped, outcome, requested]);
}

/** A dialog a link asks the page to open: Use a local model, or Find server for one server. */
export type InferenceSettingsRequest =
  | { readonly kind: "setup" }
  | { readonly kind: "find"; readonly serverId: string };

/**
 * The model servers part of Settings → Local models. Model servers are kept per computer, so it
 * shows the one chosen in the scope selector.
 */
export function ModelServersSettings({
  request = null,
  onRequestHandled,
  onRefreshed,
}: {
  /** Opens a dialog, as links from the command palette, model picker and composer do. */
  readonly request?: InferenceSettingsRequest | null;
  /** Called once the requested dialog closes, or when it can't open here. */
  readonly onRequestHandled?: () => void;
  /** Called when the user clicks "Check again" so sibling local-runtime cards refresh too. */
  readonly onRefreshed?: () => void;
}) {
  const { scope, environment, environments } = useSettingsScope();
  const chosen = scope.kind === "environment" ? environments[0] : undefined;
  // Without a computer that keeps model servers, the page can't open the dialog a link asks for.
  const unservedRequestOutcome =
    environment?.serverConfig?.environment.capabilities.inferenceServers === true
      ? "open"
      : localModelSetupRequestOutcome({
          phase: chosen?.connection.phase ?? null,
          projectScoped: scope.kind === "project" || scope.kind === "checkout",
          grantsPending: false,
          inferenceDiscovery:
            chosen === undefined
              ? false
              : chosen.serverConfig === null
                ? undefined
                : chosen.serverConfig.environment.capabilities.inferenceDiscovery === true,
          mayManageProviders: false,
        });
  useDropUnopenableRequest(request !== null, unservedRequestOutcome, onRequestHandled);
  return (
    <>
      {environment === null ? (
        <SettingsSection {...searchableSetting("inference-servers")}>
          <SettingsRow
            title={
              scope.kind === "environment"
                ? `Reconnect ${scope.label} to manage its model servers.`
                : "Connect a computer to manage its model servers."
            }
          />
        </SettingsSection>
      ) : environment.serverConfig?.environment.capabilities.inferenceServers !== true ? (
        <SettingsSection {...searchableSetting("inference-servers")}>
          <SettingsRow
            title={`${environment.label} can't keep model servers yet.`}
            description="Update Alstead Workshop on that computer to register model servers there."
          />
        </SettingsSection>
      ) : (
        <EnvironmentInferenceServers
          key={environment.environmentId}
          environment={environment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
          request={request}
          {...(onRequestHandled ? { onRequestHandled } : {})}
          {...(onRefreshed ? { onRefreshed } : {})}
        />
      )}
    </>
  );
}

/** Whether Codex on a model server gets the lean tool list; older servers don't offer it. */
function LocalCodexToolProfileRow({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const profile = useEnvironmentSettings(
    environmentId,
    (settings) => settings.localCodexToolProfile,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  return (
    <SettingsRow
      {...searchableSetting("local-codex-lean-tools")}
      serverScoped
      settingKeys={["localCodexToolProfile"]}
      description="Codex on a model server gets 33 Workshop tools instead of 83. Requests are about 40% smaller and replies come faster. It can't use the browser preview or devices. Applies the next time a thread starts Codex."
      control={
        <Switch
          checked={profile === "lean"}
          disabled={readOnly}
          aria-label="Lean tools for Codex"
          onCheckedChange={(checked) =>
            updateSettings({ localCodexToolProfile: checked ? "lean" : "full" })
          }
        />
      }
    />
  );
}

function EnvironmentInferenceServers({
  environment,
  projectScoped,
  request,
  onRequestHandled,
  onRefreshed,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
  readonly request: InferenceSettingsRequest | null;
  readonly onRequestHandled?: () => void;
  readonly onRefreshed?: () => void;
}) {
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  // Changing inference servers needs the provider-management grant, like provider instances.
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  const servers = useEnvironmentSettings(environmentId, (settings) => settings.inferenceServers);
  const pushedSnapshots =
    useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId)) ?? NO_SNAPSHOTS;
  const [refreshedSnapshots, setRefreshedSnapshots] =
    useState<ReadonlyArray<InferenceServerSnapshot>>(NO_SNAPSHOTS);
  const snapshots = latestInferenceServerSnapshots(pushedSnapshots, refreshedSnapshots);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canRefresh = useAtomValue(
    serverEnvironment.refreshInferenceServers.permissionAtom(environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshInferenceServers, {
    label: "check model servers",
  });
  const [refreshing, setRefreshing] = useState(false);
  const mayDiscover = useAtomValue(
    serverEnvironment.discoverInferenceServers.permissionAtom(environmentId),
  );
  const inferenceDiscovery = environment.serverConfig?.environment.capabilities.inferenceDiscovery;
  // An older server can't search its computer, so it offers only Add server.
  const canDiscover = mayDiscover && inferenceDiscovery === true && !readOnly;
  const requestAccess = {
    phase: environment.connection.phase,
    projectScoped,
    grantsPending: access.kind === "loading",
    inferenceDiscovery,
    mayManageProviders: mayDiscover && access.kind === "editable",
  };
  const requestOutcome =
    request === null
      ? "drop"
      : request.kind === "setup"
        ? localModelSetupRequestOutcome(requestAccess)
        : findServerRequestOutcome({
            ...requestAccess,
            server: servers[request.serverId as InferenceServerId],
          });
  useDropUnopenableRequest(request !== null, requestOutcome, onRequestHandled);
  const [openDialog, setDialog] = useState<
    | null
    | { readonly mode: "setup" }
    | { readonly mode: "find"; readonly id: InferenceServerId }
    | { readonly mode: "add"; readonly draft?: InferenceServerDraft; readonly note?: string }
    | { readonly mode: "edit"; readonly id: InferenceServerId; readonly baseUrl?: string }
  >(null);
  const dialog =
    openDialog === null && request !== null && requestOutcome === "open"
      ? request.kind === "setup"
        ? ({ mode: "setup" } as const)
        : ({ mode: "find", id: request.serverId as InferenceServerId } as const)
      : openDialog;
  const closeDialog = () => {
    setDialog(null);
    if (request !== null) onRequestHandled?.();
  };
  const { environments } = useEnvironments();
  const otherComputers = environments.filter(
    (other) =>
      other.environmentId !== environmentId &&
      other.connection.phase === "connected" &&
      other.serverConfig?.environment.capabilities.inferenceServers === true,
  );
  const entries = Object.entries(servers) as Array<[InferenceServerId, InferenceServerConfig]>;
  const editingConfig =
    dialog?.mode === "edit" || dialog?.mode === "find" ? servers[dialog.id] : undefined;
  const editing =
    (dialog?.mode === "edit" || dialog?.mode === "find") && editingConfig !== undefined
      ? { id: dialog.id, config: editingConfig }
      : undefined;

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      onRefreshed?.();
      const result = await refresh({ environmentId, input: {} });
      if (result._tag === "Success") setRefreshedSnapshots(result.value.inferenceServers);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("inference-servers")}
        headerAction={
          <div className="flex items-center gap-1">
            {entries.length > 0 ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={refreshing || !canRefresh}
                aria-busy={refreshing}
                onClick={() => void refreshAll()}
              >
                <RefreshIcon refreshing={refreshing} />
                {refreshing ? "Checking" : "Check again"}
              </Button>
            ) : null}
            {canDiscover ? (
              <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "setup" })}>
                <CpuIcon className="size-3" aria-hidden />
                Use a local model
              </Button>
            ) : null}
            {!readOnly ? (
              <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
                <PlusIcon className="size-3" aria-hidden />
                Add server
              </Button>
            ) : null}
          </div>
        }
      >
        {projectScoped ? (
          <SettingsRow
            title="Applies to the whole computer."
            description="Select a computer instead of a project to change its model servers."
          />
        ) : null}
        {entries.length === 0 ? (
          <SettingsRow
            title="No model servers registered."
            description={
              canDiscover
                ? `Use a local model finds the model servers running on ${environment.label}, such as Ollama, LM Studio, llama.cpp, vLLM or SGLang, and links an agent to one. Add server registers one at any address ${environment.label} can reach.`
                : `Register the model servers ${environment.label} can reach, such as Ollama, LM Studio, llama.cpp, vLLM or SGLang. localhost means ${environment.label} itself.`
            }
          />
        ) : (
          entries.map(([id, config]) => (
            <InferenceServerRow
              key={id}
              environmentId={environmentId}
              id={id}
              config={config}
              servers={servers}
              snapshot={snapshots.find((candidate) => candidate.id === id)}
              pushedSnapshots={pushedSnapshots}
              readOnly={readOnly}
              canManage={access.kind === "editable"}
              canFind={canDiscover && isOnThisComputer(config.baseUrl)}
              onEdit={() => setDialog({ mode: "edit", id })}
              onFind={() => setDialog({ mode: "find", id })}
              onEnabledChange={(enabled) =>
                updateSettings({ inferenceServers: { [id]: { ...config, enabled } } })
              }
              onRemove={() =>
                updateSettings({ inferenceServers: inferenceServerRemovalPatch(servers, id) })
              }
            />
          ))
        )}
        {environment.serverConfig?.environment.capabilities.localCodexToolProfile === true ? (
          <LocalCodexToolProfileRow environmentId={environmentId} readOnly={readOnly} />
        ) : null}
        {readOnly
          ? null
          : otherComputers.map((origin) => (
              <InferenceServerOffersFrom
                key={origin.environmentId}
                origin={origin}
                current={servers}
                targetLabel={environment.label}
                onAdd={(offer) =>
                  setDialog({
                    mode: "add",
                    draft: {
                      ...EMPTY_INFERENCE_SERVER_DRAFT,
                      name: offer.name,
                      baseUrl: offer.baseUrl,
                    },
                    note: offer.needsKey
                      ? `Copied from ${origin.label}; enter its API key again.`
                      : `Copied from ${origin.label}.`,
                  })
                }
              />
            ))}
      </SettingsSection>
      {dialog?.mode === "setup" && canDiscover ? (
        <UseLocalModelDialog
          environmentId={environmentId}
          computerLabel={environment.label}
          onAddServer={(baseUrl) => {
            closeDialog();
            setDialog({
              mode: "add",
              draft: { ...EMPTY_INFERENCE_SERVER_DRAFT, baseUrl },
              note: "It lists its models only with an API key.",
            });
          }}
          onClose={closeDialog}
        />
      ) : null}
      {dialog?.mode === "find" && canDiscover && editing !== undefined ? (
        <FindInferenceServerDialog
          environmentId={environmentId}
          computerLabel={environment.label}
          id={editing.id}
          config={editing.config}
          lastModelIds={
            snapshots
              .find((candidate) => candidate.id === editing.id)
              ?.models.map((model) => model.id) ?? []
          }
          onBack={() => void refreshAll()}
          onChangeAddress={(baseUrl) =>
            setDialog({
              mode: "edit",
              id: editing.id,
              ...(baseUrl === undefined ? {} : { baseUrl }),
            })
          }
          onClose={closeDialog}
        />
      ) : null}
      {dialog !== null &&
      !readOnly &&
      (dialog.mode === "add" || (dialog.mode === "edit" && editing !== undefined)) ? (
        <InferenceServerDialog
          onClose={closeDialog}
          environmentId={environmentId}
          environmentLabel={environment.label}
          servers={servers}
          {...(editing === undefined ? {} : { existing: editing })}
          {...(dialog.mode === "edit" && dialog.baseUrl !== undefined
            ? { initialBaseUrl: dialog.baseUrl }
            : {})}
          {...(dialog.mode === "add" && dialog.draft !== undefined
            ? { initialDraft: dialog.draft }
            : {})}
          {...(dialog.mode === "add" && dialog.note !== undefined ? { note: dialog.note } : {})}
        />
      ) : null}
    </>
  );
}

function InferenceServerRow({
  environmentId,
  id,
  config,
  servers,
  snapshot,
  pushedSnapshots,
  readOnly,
  canManage,
  canFind,
  onEdit,
  onFind,
  onEnabledChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: InferenceServerId;
  readonly config: InferenceServerConfig;
  readonly servers: InferenceServers;
  readonly snapshot: InferenceServerSnapshot | undefined;
  /** What the server pushed, to tell a pushed snapshot from a newer manual check. */
  readonly pushedSnapshots: ReadonlyArray<InferenceServerSnapshot>;
  readonly readOnly: boolean;
  /** The user holds the grant that edits model servers on this computer. */
  readonly canManage: boolean;
  /** It is on the computer that checks it, which can look for where it went. */
  readonly canFind: boolean;
  readonly onEdit: () => void;
  readonly onFind: () => void;
  readonly onEnabledChange: (enabled: boolean) => void;
  readonly onRemove: () => void;
}) {
  const name = inferenceServerDisplayName(id, config);
  // A snapshot from before the server was turned on describes an earlier probe.
  const current = config.enabled && snapshot?.enabled ? snapshot : undefined;
  const load = current ? describeInferenceServerLoad(current) : null;
  const details = [
    config.baseUrl,
    current?.engine,
    describeInferenceServerFallback(config, servers),
  ].filter((part): part is string => part !== undefined && part !== null);
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 wrap-anywhere">{name}</span>
          {!config.enabled ? (
            <Badge variant="outline" size="sm">
              Off
            </Badge>
          ) : current ? (
            <Badge variant={STATUS_BADGE_VARIANTS[current.status]} size="sm">
              {INFERENCE_SERVER_STATUS_LABELS[current.status]}
            </Badge>
          ) : null}
        </span>
      }
      description={<span className="break-all">{details.join(" · ")}</span>}
      status={
        config.enabled ? (
          current ? (
            <div className="grid gap-1">
              {current.message ? <p className="wrap-anywhere">{current.message}</p> : null}
              {current.checkedAt !== null ? (
                <InferenceServerCheckedAt
                  checkedAt={current.checkedAt}
                  source={inferenceServerSnapshotSource(current, pushedSnapshots)}
                />
              ) : null}
              {load ? <p>{load}</p> : null}
              {current.models.length > 0 ? (
                <ul className="grid gap-0.5">
                  {current.models.map((model) => {
                    const context = describeInferenceModelContext(model);
                    return (
                      <li key={model.id} className="wrap-anywhere">
                        <span className="font-mono text-foreground">{model.id}</span>
                        {context ? ` · ${context}` : null}{" "}
                        <ModelFitBadge
                          environmentId={environmentId}
                          model={model}
                          engine={current.engine}
                          onThisComputer={current.onThisComputer === true}
                        />
                        <InferenceModelImages
                          environmentId={environmentId}
                          serverId={id}
                          model={model}
                          canCheck={current.status === "ready" && canManage}
                        />
                      </li>
                    );
                  })}
                </ul>
              ) : current.status === "ready" ? (
                <p>No models reported.</p>
              ) : null}
            </div>
          ) : (
            "Not checked yet."
          )
        ) : null
      }
      control={
        !readOnly ? (
          <div className="flex items-center gap-1">
            {canFind && (current?.status === "unreachable" || current?.status === "error") ? (
              <Button size="xs" variant="outline" onClick={onFind}>
                <SearchIcon className="size-3" aria-hidden />
                Find server
              </Button>
            ) : null}
            <Switch
              checked={config.enabled}
              onCheckedChange={(checked) => onEnabledChange(Boolean(checked))}
              aria-label={`Use ${name}`}
            />
            <Button size="xs" variant="ghost" onClick={onEdit}>
              Edit
            </Button>
            <RemoveInferenceServerButton label={name} onConfirm={onRemove} />
          </div>
        ) : null
      }
    />
  );
}

/** Servers registered on another connected computer that this one lacks, each one click to add. */
function InferenceServerOffersFrom({
  origin,
  current,
  targetLabel,
  onAdd,
}: {
  readonly origin: EnvironmentPresentation;
  readonly current: InferenceServers;
  readonly targetLabel: string;
  readonly onAdd: (offer: InferenceServerOffer) => void;
}) {
  const originServers = useEnvironmentSettings(
    origin.environmentId,
    (settings) => settings.inferenceServers,
  );
  const offers = inferenceServerOffers(current, {
    servers: originServers,
    host: inferenceServerOriginHost(origin.label, origin.serverConfig?.directEndpoints),
  });
  return offers.map((offer) => (
    <SettingsRow
      key={offer.id}
      title={`${offer.name} on ${origin.label}`}
      description={`Use it from ${targetLabel} at ${offer.baseUrl}.`}
      control={
        <Button size="xs" variant="outline" onClick={() => onAdd(offer)}>
          <PlusIcon className="size-3" aria-hidden />
          Add here
        </Button>
      }
    />
  ));
}

/** Re-renders only when the label changes: at most once a minute, or once a day for a pushed time. */
function InferenceServerCheckedAt({
  checkedAt,
  source,
}: {
  readonly checkedAt: string;
  readonly source: InferenceServerSnapshotSource;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const subscribe = useCallback(
    (onChange: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        const next = describeInferenceServerCheckedAt(
          checkedAt,
          source,
          timestampFormat,
          Date.now(),
        );
        if (next === null) return;
        timer = setTimeout(() => {
          onChange();
          schedule();
        }, next.msUntilChange);
      };
      schedule();
      return () => clearTimeout(timer);
    },
    [checkedAt, source, timestampFormat],
  );
  const readLabel = () =>
    describeInferenceServerCheckedAt(checkedAt, source, timestampFormat, Date.now())?.label ?? null;
  const label = useSyncExternalStore(subscribe, readLabel, readLabel);
  return label === null ? null : <p>{label}</p>;
}

/** Removing a server deletes its stored key, so it requires confirmation. */
function RemoveInferenceServerButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        Remove
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its API key is deleted from this computer, and provider instances linked to it show a
              warning until you choose another server. The model server itself is untouched; add it
              again with its address and key to bring it back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              Remove server
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
