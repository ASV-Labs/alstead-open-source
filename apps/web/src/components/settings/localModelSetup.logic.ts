import {
  ProviderDriverKind,
  ProviderInstanceId,
  type InferenceApiProtocol,
  type InferenceDiscoveredServer,
  type InferenceServerConfig,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@alstead/contracts";
import type { EnvironmentConnectionPhase } from "@alstead/client-runtime/connection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { inferenceServerIdFromName, isLoopbackHost } from "./InferenceSettings.logic";

const decodeInstanceId = Schema.decodeOption(ProviderInstanceId);

/** Agents that reach a model server through Workshop's gateway, best first, and the API each needs. */
const LOCAL_MODEL_AGENTS = [
  { driver: ProviderDriverKind.make("pi"), label: "Pi", protocol: "chat-completions" },
  { driver: ProviderDriverKind.make("opencode"), label: "OpenCode", protocol: "chat-completions" },
  { driver: ProviderDriverKind.make("codex"), label: "Codex", protocol: "responses" },
] as const satisfies ReadonlyArray<{
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly protocol: InferenceApiProtocol;
}>;

const PROTOCOL_LABELS: Readonly<Record<string, string>> = {
  "chat-completions": "OpenAI Chat Completions",
  responses: "OpenAI Responses",
};

export interface LocalModelAgent {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  /** Codex on a local model server is experimental. */
  readonly experimental: boolean;
  /** Why it cannot be linked to this server; absent when it can. */
  readonly unavailableReason?: string;
}

/**
 * Pi, OpenCode and Codex in that order. Only an agent installed and turned on on the computer can
 * be linked, and only to a server that answered the API it speaks.
 */
export function localModelAgents(
  server: Pick<InferenceDiscoveredServer, "apiProtocols">,
  providers: ReadonlyArray<Pick<ServerProvider, "driver" | "installed" | "enabled">>,
  computerLabel: string,
): ReadonlyArray<LocalModelAgent> {
  return LOCAL_MODEL_AGENTS.map((agent) => {
    const instances = providers.filter((provider) => provider.driver === agent.driver);
    const hasEnabledInstalled = instances.some(
      (provider) => provider.enabled && provider.installed,
    );
    const hasEnabledMissing = instances.some((provider) => provider.enabled && !provider.installed);
    const hasDisabled = instances.some((provider) => !provider.enabled);
    const unavailableReason = hasEnabledInstalled
      ? server.apiProtocols?.includes(agent.protocol) === true
        ? undefined
        : `The server did not answer the ${PROTOCOL_LABELS[agent.protocol]} API ${agent.label} needs.`
      : instances.some((provider) => provider.installed) || (hasDisabled && !hasEnabledMissing)
        ? `${agent.label} is turned off on ${computerLabel}.`
        : `${agent.label} is not installed on ${computerLabel}.`;
    return {
      driver: agent.driver,
      label: agent.label,
      experimental: agent.driver === "codex",
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
    };
  });
}

function portOf(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return "";
  }
}

/** The loopback address `baseUrl` amounts to, so `127.0.0.1` and `localhost` compare equal. */
function loopbackKey(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl.trim());
    if (!isLoopbackHost(url.hostname.toLowerCase())) return null;
    return `${url.protocol}//localhost:${portOf(baseUrl)}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Whether a registered server's address is on the computer that checks it. */
export function isOnThisComputer(baseUrl: string): boolean {
  return loopbackKey(baseUrl) !== null;
}

/** What decides whether a computer offers Use a local model and Find server, wherever they start. */
export interface LocalModelAccess {
  /** The computer's `inferenceDiscovery` capability; undefined until its config arrives. */
  readonly inferenceDiscovery: boolean | undefined;
  /** The discovery command's permission, which Settings → Local models also edits with. */
  readonly mayManageProviders: boolean;
}

export function canSetUpLocalModels(access: LocalModelAccess): boolean {
  return access.inferenceDiscovery === true && access.mayManageProviders;
}

/** The composer's model picker offers Use a local model until the computer has any model server. */
export function offersLocalModelInPicker(
  input: LocalModelAccess & {
    /** The computer's registered model servers; undefined until its settings arrive. */
    readonly servers: Readonly<Record<string, unknown>> | undefined;
  },
): boolean {
  return (
    canSetUpLocalModels(input) &&
    input.servers !== undefined &&
    Object.keys(input.servers).length === 0
  );
}

/** The computers the command palette offers Use a local model on, one entry each. */
export function localModelSetupComputers<T extends LocalModelAccess>(
  computers: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return computers.filter(canSetUpLocalModels);
}

/**
 * What Settings → Local models does with a link asking it to open Use a local model: open it, wait
 * while the computer connects or its grants load, or drop the request so it doesn't linger in the
 * address and open later by surprise.
 */
export function localModelSetupRequestOutcome(
  input: LocalModelAccess & {
    /** The chosen computer's connection; null when Settings shows no single computer. */
    readonly phase: EnvironmentConnectionPhase | null;
    /** A project scope shows the computer's servers read-only. */
    readonly projectScoped: boolean;
    /** The connection's grants are still loading, so the permission reads false for now. */
    readonly grantsPending: boolean;
  },
): "open" | "wait" | "drop" {
  if (input.phase === "connecting" || input.phase === "reconnecting") return "wait";
  if (input.phase !== "connected" || input.projectScoped) return "drop";
  if (input.inferenceDiscovery === undefined || input.grantsPending) return "wait";
  return canSetUpLocalModels(input) ? "open" : "drop";
}

/** Like Use a local model, but Find server also needs the server registered on that computer itself. */
export function findServerRequestOutcome(
  input: Parameters<typeof localModelSetupRequestOutcome>[0] & {
    readonly server: Pick<InferenceServerConfig, "baseUrl"> | undefined;
  },
): "open" | "wait" | "drop" {
  const outcome = localModelSetupRequestOutcome(input);
  return outcome === "open" &&
    (input.server === undefined || !isOnThisComputer(input.server.baseUrl))
    ? "drop"
    : outcome;
}

/** The API an agent speaks to a linked model server; undefined for agents that can't be linked. */
export function localModelAgentProtocol(driver: string): InferenceApiProtocol | undefined {
  return LOCAL_MODEL_AGENTS.find((agent) => agent.driver === driver)?.protocol;
}

export interface InferenceServerDownNotice {
  readonly id: string;
  readonly name: string;
  /** Find server can move it: the user may, and it is on the computer discovery searches. */
  readonly canFind: boolean;
  /** The user may manage this computer's model servers, if not through Find server. */
  readonly mayManage: boolean;
}

/**
 * Why the composer says the chosen model's linked server isn't answering: it is on and its last
 * check found it unreachable or failing, and no ready fallback will take the request instead. Like
 * the gateway, a fallback takes it when it is on, ready, lists the model and answers the agent's
 * API. Everyone sees the notice; Find server is only for those who can use it on that server.
 */
export function inferenceServerDownNotice(
  input: LocalModelAccess & {
    readonly serverId: string | undefined;
    /** The selected model; a model counts as listed when it is an id or ends with `/<id>`. */
    readonly modelSlug: string;
    readonly protocol: InferenceApiProtocol | undefined;
    readonly servers: Readonly<
      Record<string, Pick<InferenceServerConfig, "baseUrl" | "enabled" | "fallbackServerId">>
    >;
    readonly snapshots: ReadonlyArray<
      Pick<InferenceServerSnapshot, "id" | "status" | "displayName" | "models" | "apiProtocols">
    >;
  },
): InferenceServerDownNotice | null {
  const { serverId, modelSlug } = input;
  if (serverId === undefined) return null;
  const config = input.servers[serverId];
  const snapshot = input.snapshots.find((candidate) => candidate.id === serverId);
  if (
    config?.enabled !== true ||
    (snapshot?.status !== "unreachable" && snapshot?.status !== "error")
  ) {
    return null;
  }
  const fallbackId = config.fallbackServerId;
  const fallback =
    fallbackId === undefined ||
    fallbackId === serverId ||
    input.servers[fallbackId]?.enabled !== true
      ? undefined
      : input.snapshots.find((candidate) => candidate.id === fallbackId);
  const fallbackServes =
    fallback?.status === "ready" &&
    input.protocol !== undefined &&
    fallback.apiProtocols?.includes(input.protocol) === true &&
    fallback.models.some((model) => modelSlug === model.id || modelSlug.endsWith(`/${model.id}`));
  if (fallbackServes) return null;
  return {
    id: serverId,
    name: snapshot.displayName,
    canFind: canSetUpLocalModels(input) && isOnThisComputer(config.baseUrl),
    mayManage: input.mayManageProviders,
  };
}

function firstFreeId<T>(
  candidates: ReadonlyArray<string>,
  taken: ReadonlySet<string>,
  decode: (raw: string) => T | null,
): T | null {
  for (const raw of candidates) {
    const id = decode(raw);
    if (id !== null && !taken.has(String(id))) return id;
  }
  for (let suffix = 2; suffix < 100; suffix++) {
    const id = decode(`${candidates[0]}-${suffix}`);
    if (id !== null && !taken.has(String(id))) return id;
  }
  return null;
}

export interface LocalModelSetupPlan {
  readonly serverId: InferenceServerId;
  readonly serverName: string;
  /** The entry to save; null when the registered one already fits. */
  readonly serverConfig: InferenceServerConfig | null;
  /** The linked instance and the slug it lists the model under; null without an agent. */
  readonly link: {
    readonly instanceId: ProviderInstanceId;
    /** The instance to create or turn on; null when a linked one is ready to reuse. */
    readonly mutation: ProviderInstanceMutation | null;
    readonly modelSlug: string;
  } | null;
}

/**
 * The model slug a linked agent lists: Pi and OpenCode name the server's models under their
 * managed `alstead-<server>` provider, Codex lists them by their own ids.
 */
export function linkedModelSlug(
  driver: ProviderDriverKind,
  serverId: InferenceServerId,
  modelId: string,
): string {
  return driver === "codex" ? modelId : `alstead-${serverId}/${modelId}`;
}

/**
 * What one setup writes. A server already registered at the address, and an instance of the
 * agent already linked to it, are reused rather than duplicated, so running it twice changes
 * nothing.
 */
export function planLocalModelSetup(input: {
  readonly settings: Pick<ServerSettings, "inferenceServers" | "providerInstances">;
  readonly server: Pick<InferenceDiscoveredServer, "baseUrl" | "engine" | "registeredServerId">;
  readonly modelId: string;
  readonly agent: Pick<LocalModelAgent, "driver" | "label"> | null;
}): LocalModelSetupPlan | null {
  const { settings, server } = input;
  // A search run before an earlier setup saved the server still names it by address.
  const key = loopbackKey(server.baseUrl);
  const registeredId =
    server.registeredServerId ??
    (Object.entries(settings.inferenceServers).find(
      ([, config]) => key !== null && loopbackKey(config.baseUrl) === key,
    )?.[0] as InferenceServerId | undefined);
  const registered =
    registeredId === undefined ? undefined : settings.inferenceServers[registeredId];

  let serverId: InferenceServerId;
  let serverName: string;
  let serverConfig: InferenceServerConfig | null;
  if (registeredId !== undefined && registered !== undefined) {
    serverId = registeredId;
    serverName = registered.displayName ?? registeredId;
    serverConfig = registered.enabled ? null : { ...registered, enabled: true };
  } else {
    const port = portOf(server.baseUrl);
    const name = server.engine ?? "Local model server";
    const id = firstFreeId(
      [name, `${name}-${port}`],
      new Set(Object.keys(settings.inferenceServers)),
      inferenceServerIdFromName,
    );
    if (id === null) return null;
    serverId = id;
    serverName = id === inferenceServerIdFromName(name) ? name : `${name} :${port}`;
    serverConfig = { displayName: serverName, baseUrl: server.baseUrl, apiKey: "", enabled: true };
  }

  if (input.agent === null) return { serverId, serverName, serverConfig, link: null };
  const modelSlug = linkedModelSlug(input.agent.driver, serverId, input.modelId);
  const linked = Object.entries(settings.providerInstances).find(
    ([, instance]) =>
      instance.driver === input.agent?.driver && instance.inferenceServerId === serverId,
  );
  if (linked !== undefined) {
    const [rawId, instance] = linked;
    const instanceId = ProviderInstanceId.make(rawId);
    return {
      serverId,
      serverName,
      serverConfig,
      link: {
        instanceId,
        modelSlug,
        mutation:
          instance.enabled === false ||
          (instance.driver === "opencode" && instance.enabled !== true)
            ? { operation: "upsert", instanceId, instance: { ...instance, enabled: true } }
            : null,
      },
    };
  }
  const instanceId = firstFreeId(
    [`${input.agent.driver}-${serverId}`],
    new Set(Object.keys(settings.providerInstances)),
    (raw) => Option.getOrNull(decodeInstanceId(raw)),
  );
  if (instanceId === null) return null;
  const instance: ProviderInstanceConfig = {
    driver: input.agent.driver,
    displayName: `${input.agent.label} · ${serverName}`,
    inferenceServerId: serverId,
    enabled: true,
  };
  return {
    serverId,
    serverName,
    serverConfig,
    link: { instanceId, modelSlug, mutation: { operation: "create", instanceId, instance } },
  };
}

/** The one `server.updateSettings` payload that carries out a plan, or null when nothing changes. */
export function localModelSetupWrite(
  plan: LocalModelSetupPlan,
  makeDefault: boolean,
): {
  readonly patch: ServerSettingsPatch;
  readonly providerInstanceMutation?: ProviderInstanceMutation;
} | null {
  const patch: ServerSettingsPatch = {
    ...(plan.serverConfig === null
      ? {}
      : { inferenceServers: { [plan.serverId]: plan.serverConfig } }),
    ...(makeDefault && plan.link !== null
      ? {
          defaultModelSelection: {
            instanceId: plan.link.instanceId,
            model: plan.link.modelSlug,
          },
        }
      : {}),
  };
  const mutation = plan.link?.mutation ?? null;
  if (Object.keys(patch).length === 0 && mutation === null) return null;
  return mutation === null ? { patch } : { patch, providerInstanceMutation: mutation };
}

/**
 * How the setup offers its model as the default for new threads. With no default yet, or this
 * one already, the box starts ticked. Another default is replaced only when the user ticks the
 * box, and `replaces` is kept so the saved step can put it back.
 */
export function localModelDefaultOffer(
  current: ModelSelection | null | undefined,
  link: LocalModelSetupPlan["link"],
): { readonly ticked: boolean; readonly replaces: ModelSelection | null } {
  if (
    current === null ||
    current === undefined ||
    (link !== null && current.instanceId === link.instanceId && current.model === link.modelSlug)
  ) {
    return { ticked: true, replaces: null };
  }
  return { ticked: false, replaces: current };
}

export type RepairCandidate = {
  readonly server: InferenceDiscoveredServer;
  /** It serves a model the registered server served. */
  readonly sameModel: boolean;
};

/**
 * Where a registered server on this computer may have moved: servers no other entry owns that
 * list models or ask for a key, those serving a model it served first. `back` is set when it answers again at
 * its own address.
 */
export function repairCandidates(
  servers: ReadonlyArray<InferenceDiscoveredServer>,
  id: InferenceServerId,
  knownModelIds: ReadonlySet<string>,
): { readonly back: boolean; readonly candidates: ReadonlyArray<RepairCandidate> } {
  return {
    back: servers.some((server) => server.registeredServerId === id),
    candidates: servers
      .filter(
        (server) =>
          server.registeredServerId === undefined &&
          (server.models.length > 0 || server.needsKey === true),
      )
      .map((server) => ({
        server,
        sameModel: server.models.some((model) => knownModelIds.has(model.id)),
      }))
      .toSorted((left, right) => Number(right.sameModel) - Number(left.sameModel)),
  };
}

/** Models a server served, as far as settings still say: selections naming its gateway entry. */
export function knownServerModelIds(
  id: InferenceServerId,
  selections: ReadonlyArray<{ readonly model: string } | null | undefined>,
): ReadonlySet<string> {
  const prefixes = [`alstead-${id}/`, `t3-${id}/`];
  return new Set(
    selections.flatMap((selection) => {
      const model = selection?.model;
      if (!model) return [];
      const matched = prefixes.find((prefix) => model.startsWith(prefix));
      return matched ? [model.slice(matched.length)] : [];
    }),
  );
}

/** Whether moving a registered server to `baseUrl` deletes its saved key, which stays only on its origin. */
export function inferenceServerMoveDropsKey(config: InferenceServerConfig, baseUrl: string) {
  if (config.apiKey === "") return false;
  try {
    return new URL(config.baseUrl).origin !== new URL(baseUrl).origin;
  } catch {
    return true;
  }
}
