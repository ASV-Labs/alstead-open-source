import {
  inferenceServerBaseUrlProblem,
  InferenceServerId,
  isLocalProviderInstance,
  type InferenceServerConfig,
  type InferenceServerModel,
  type InferenceServerSnapshot,
  type ProviderInstanceConfig,
  type ProviderInstanceInference,
  type ServerSettings,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  formatDayAwareTimestamp,
  formatRelativeTimeLabel,
  msUntilRelativeTimeChange,
} from "../../timestampFormat";

const decodeInferenceServerId = Schema.decodeOption(InferenceServerId);

export type InferenceServers = ServerSettings["inferenceServers"];

/**
 * An OpenAI-compatible root the server can probe. A bare host gets `/v1`, the root every supported
 * engine serves. The server refuses the same addresses (`inferenceServerBaseUrlProblem`), with the
 * same messages: credentials and query strings would be stored and shown in plain text, while the
 * API key field is kept as a secret.
 */
export function normalizeInferenceServerBaseUrl(raw: string): Result.Result<string, string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Result.fail("Enter the server's address.");
  const problem = inferenceServerBaseUrlProblem(trimmed);
  if (problem !== undefined) return Result.fail(problem);
  const url = new URL(trimmed);
  const path = url.pathname.replace(/\/+$/, "");
  return Result.succeed(`${url.origin}${path === "" ? "/v1" : path}`);
}

/** Stable and readable in settings.json, so re-adding a server under the same name keeps its links. */
export function inferenceServerIdFromName(name: string): InferenceServerId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") return null;
  const id = (/^[a-z]/.test(slug) ? slug : `server-${slug}`).slice(0, 64).replace(/-+$/, "");
  return Option.getOrNull(decodeInferenceServerId(id));
}

export interface InferenceServerDraft {
  readonly name: string;
  readonly baseUrl: string;
  /** A replacement key typed into the form; empty keeps the saved one. */
  readonly apiKey: string;
  /** The saved key as the server echoed it: empty, or its redaction marker. Never shown. */
  readonly savedApiKey: string;
  readonly clearApiKey: boolean;
  readonly maxConcurrency: string;
  /** Another registered server's id, or "" for none. */
  readonly fallbackServerId: string;
  /** Whether the gateway stops this server's runaway replies; on unless opted out. */
  readonly watchdog: boolean;
}

export const EMPTY_INFERENCE_SERVER_DRAFT: InferenceServerDraft = {
  name: "",
  baseUrl: "",
  apiKey: "",
  savedApiKey: "",
  clearApiKey: false,
  maxConcurrency: "",
  fallbackServerId: "",
  watchdog: true,
};

export function draftFromInferenceServer(config: InferenceServerConfig): InferenceServerDraft {
  return {
    name: config.displayName ?? "",
    baseUrl: config.baseUrl,
    apiKey: "",
    // Sending the redaction marker back unchanged keeps the stored key.
    savedApiKey: config.apiKey,
    clearApiKey: false,
    maxConcurrency: config.maxConcurrency === undefined ? "" : String(config.maxConcurrency),
    fallbackServerId: config.fallbackServerId ?? "",
    watchdog: config.watchdog?.enabled !== false,
  };
}

const originOf = (address: string): string | null => {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
};

/**
 * Whether saving this draft drops the saved key: its address moves the server to another host and
 * no replacement key was typed. The server drops it too, so a key never follows a server's address
 * to a host it wasn't entered for.
 */
export function inferenceServerDraftDropsSavedKey(
  draft: InferenceServerDraft,
  savedBaseUrl: string | undefined,
): boolean {
  if (savedBaseUrl === undefined || draft.savedApiKey === "" || draft.clearApiKey) return false;
  if (draft.apiKey.trim() !== "") return false;
  const next = normalizeInferenceServerBaseUrl(draft.baseUrl);
  if (Result.isFailure(next)) return false;
  const before = originOf(savedBaseUrl);
  return before === null || before !== originOf(next.success);
}

export type InferenceServerTarget =
  | { readonly mode: "add" }
  | {
      readonly mode: "edit";
      readonly id: InferenceServerId;
      readonly config: InferenceServerConfig;
    };

export type InferenceServerDraftIssues = {
  readonly [Field in "name" | "baseUrl" | "maxConcurrency" | "fallbackServerId"]?: string;
};

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function inferenceServerFromDraft(
  draft: InferenceServerDraft,
  existingIds: ReadonlySet<string>,
  target: InferenceServerTarget,
): Result.Result<
  { readonly id: InferenceServerId; readonly config: InferenceServerConfig },
  InferenceServerDraftIssues
> {
  const issues: { -readonly [Field in keyof InferenceServerDraftIssues]?: string } = {};
  const baseUrl = normalizeInferenceServerBaseUrl(draft.baseUrl);
  if (Result.isFailure(baseUrl)) issues.baseUrl = baseUrl.failure;

  const name = draft.name.trim();
  let id: InferenceServerId | null = null;
  if (target.mode === "edit") {
    id = target.id;
  } else {
    let host = "";
    if (Result.isSuccess(baseUrl)) host = new URL(baseUrl.success).hostname;
    id = inferenceServerIdFromName(name || host);
    if (id === null && name !== "") issues.name = "The name needs at least one letter or digit.";
    else if (id !== null && existingIds.has(id)) issues.name = "A server with this name exists.";
  }

  const concurrencyText = draft.maxConcurrency.trim();
  const maxConcurrency = concurrencyText === "" ? undefined : Number(concurrencyText);
  if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) {
    issues.maxConcurrency = "Enter a whole number of 1 or more, or leave it empty.";
  }

  const fallbackServerId =
    draft.fallbackServerId === "" ? undefined : (draft.fallbackServerId as InferenceServerId);
  if (
    fallbackServerId !== undefined &&
    (fallbackServerId === id || !existingIds.has(fallbackServerId))
  ) {
    issues.fallbackServerId = "Choose another registered server, or none.";
  }

  if (id === null || Result.isFailure(baseUrl) || Object.keys(issues).length > 0) {
    return Result.fail(issues);
  }
  const replacementKey = draft.apiKey.trim();
  const dropsSavedKey = inferenceServerDraftDropsSavedKey(
    draft,
    target.mode === "edit" ? target.config.baseUrl : undefined,
  );
  const apiKey = draft.clearApiKey || dropsSavedKey ? "" : replacementKey || draft.savedApiKey;
  // Keep fields this form does not edit, so a newer server's additions survive a save.
  const {
    displayName: _displayName,
    maxConcurrency: _maxConcurrency,
    fallbackServerId: _fallbackServerId,
    watchdog: savedWatchdog,
    ...kept
  }: InferenceServerConfig = target.mode === "edit"
    ? target.config
    : { baseUrl: baseUrl.success, apiKey, enabled: true };
  // On is the default, so it is saved by omission; other watchdog fields are kept either way.
  const { enabled: _watchdogEnabled, ...watchdogKept } = savedWatchdog ?? {};
  const watchdog = draft.watchdog ? watchdogKept : { ...watchdogKept, enabled: false };
  return Result.succeed({
    id,
    config: {
      ...kept,
      ...(name === "" ? {} : { displayName: name }),
      baseUrl: baseUrl.success,
      apiKey,
      ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
      ...(fallbackServerId === undefined ? {} : { fallbackServerId }),
      ...(Object.keys(watchdog).length === 0 ? {} : { watchdog }),
    },
  });
}

export function inferenceServerDisplayName(
  id: string,
  config: Pick<InferenceServerConfig, "displayName"> | undefined,
): string {
  return config?.displayName?.trim() || id;
}

export type InferenceServerLink =
  | { readonly kind: "none" }
  | { readonly kind: "enabled"; readonly name: string }
  | { readonly kind: "disabled"; readonly name: string }
  | { readonly kind: "missing"; readonly id: string };

/** What a provider instance's `inferenceServerId` points at in its computer's settings. */
export function resolveInferenceServerLink(
  inferenceServerId: string | undefined,
  servers: InferenceServers,
): InferenceServerLink {
  if (inferenceServerId === undefined) return { kind: "none" };
  const config = servers[inferenceServerId as InferenceServerId];
  if (config === undefined) return { kind: "missing", id: inferenceServerId };
  const name = inferenceServerDisplayName(inferenceServerId, config);
  return config.enabled ? { kind: "enabled", name } : { kind: "disabled", name };
}

export interface ProviderInstanceLocality {
  /** Whether the instance counts as local, decided as the server does (`isLocalProviderInstance`). */
  readonly local: boolean;
  /** Whether its server link alone, without a mark, makes it local. */
  readonly linkMakesLocal: boolean;
  /** Why "Runs local models" reads as it does when the link has a say in it. */
  readonly note: string | null;
}

/**
 * The "Runs local models" switch of a provider instance. A link counts only while its server is on
 * and on a private network, and a mark set by hand always wins, so "cloud" can overrule a link.
 */
export function describeProviderInstanceLocality(
  instance: Pick<ProviderInstanceConfig, "inference" | "inferenceServerId">,
  servers: InferenceServers,
): ProviderInstanceLocality {
  const linkMakesLocal =
    instance.inferenceServerId !== undefined &&
    isLocalProviderInstance({ inferenceServerId: instance.inferenceServerId }, servers);
  const link = resolveInferenceServerLink(instance.inferenceServerId, servers);
  let note: string | null = null;
  if (link.kind === "enabled" && linkMakesLocal) {
    note =
      instance.inference === "cloud"
        ? `Turned off here, although ${link.name} is on your own network.`
        : `Counts as local because ${link.name} is on your own network. Turn this off if that server passes requests on to a cloud model.`;
  } else if (link.kind === "enabled" && instance.inference === undefined) {
    note = `${link.name} is not on a private network, so linking it doesn't make this instance local. Turn this on if every model it serves runs on a computer you control.`;
  }
  return { local: isLocalProviderInstance(instance, servers), linkMakesLocal, note };
}

/** The mark that makes an instance local or not: none when its link already decides the same. */
export function providerInstanceInferenceMark(
  locality: Pick<ProviderInstanceLocality, "linkMakesLocal">,
  local: boolean,
): ProviderInstanceInference | undefined {
  if (local === locality.linkMakesLocal) return undefined;
  return local ? "local" : "cloud";
}

/** The summary note for a server's fallback, or null when it has none. */
export function describeInferenceServerFallback(
  config: Pick<InferenceServerConfig, "fallbackServerId">,
  servers: InferenceServers,
): string | null {
  const link = resolveInferenceServerLink(config.fallbackServerId, servers);
  switch (link.kind) {
    case "none":
      return null;
    case "enabled":
      return `fallback ${link.name}`;
    case "disabled":
      return `fallback ${link.name} (off)`;
    case "missing":
      return `fallback ${link.id} (not registered)`;
  }
}

/** Removes a server and, in the same patch, clears it as the fallback of the others. */
export function inferenceServerRemovalPatch(
  servers: InferenceServers,
  id: InferenceServerId,
): Record<InferenceServerId, InferenceServerConfig | null> {
  const patch: Record<InferenceServerId, InferenceServerConfig | null> = { [id]: null };
  for (const [otherId, config] of Object.entries(servers) as Array<
    [InferenceServerId, InferenceServerConfig]
  >) {
    if (otherId === id || config.fallbackServerId !== id) continue;
    const { fallbackServerId: _removed, ...rest } = config;
    patch[otherId] = rest;
  }
  return patch;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/** "128k context", with the trained window only when the server serves a different one. */
export function describeInferenceModelContext(model: InferenceServerModel): string | null {
  const served = model.servedContextWindow;
  const trained = model.trainedContextWindow;
  if (served === undefined) {
    return trained === undefined ? null : `trained for ${formatTokens(trained)}`;
  }
  const base = `${formatTokens(served)} context`;
  return trained !== undefined && trained !== served
    ? `${base} (trained ${formatTokens(trained)})`
    : base;
}

export function describeInferenceServerLoad(
  snapshot: Pick<InferenceServerSnapshot, "load" | "maxConcurrentRequests">,
): string | null {
  const parts: string[] = [];
  if (snapshot.load) {
    parts.push(`${snapshot.load.running} running`, `${snapshot.load.waiting} waiting`);
  }
  if (snapshot.maxConcurrentRequests !== undefined) {
    parts.push(`up to ${snapshot.maxConcurrentRequests} at once`);
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

export interface InferenceServerCheckedAt {
  readonly label: string;
  /** When the label next changes. */
  readonly msUntilChange: number;
}

/**
 * Where a shown snapshot came from: `pushed` by the server, which sends a probe only when it
 * changes something, or `refreshed` by a check this client asked for.
 */
export type InferenceServerSnapshotSource = "pushed" | "refreshed";

/**
 * A pushed snapshot's check time is when something last changed, not when the server last looked,
 * so it reads "No change since 2:14 PM" (a date once it is not from today). A check this client
 * asked for reads "Checked 3m ago". Null for an unreadable time.
 */
export function describeInferenceServerCheckedAt(
  checkedAt: string,
  source: InferenceServerSnapshotSource,
  timestampFormat: TimestampFormat,
  nowMs: number,
): InferenceServerCheckedAt | null {
  if (source === "refreshed") {
    const msUntilChange = msUntilRelativeTimeChange(checkedAt, nowMs);
    if (msUntilChange === null) return null;
    return { label: `Checked ${formatRelativeTimeLabel(checkedAt, nowMs)}`, msUntilChange };
  }
  const since = formatDayAwareTimestamp(checkedAt, timestampFormat, nowMs);
  if (since === "") return null;
  // The day-aware time changes only when a local day ends.
  const now = new Date(nowMs);
  const nextDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return { label: `No change since ${since}`, msUntilChange: nextDayMs - nowMs };
}

/**
 * The server sends a probe only when it finds a change that matters, not a newer check time or
 * load, so the snapshots it pushed keep the check that last changed something. A refresh this client
 * asked for returns every server's latest check: where that is newer, it is what to show. Entries
 * not replaced are the pushed objects themselves, which is how {@link inferenceServerSnapshotSource}
 * tells them apart.
 */
export function latestInferenceServerSnapshots(
  pushed: ReadonlyArray<InferenceServerSnapshot>,
  refreshed: ReadonlyArray<InferenceServerSnapshot>,
): ReadonlyArray<InferenceServerSnapshot> {
  if (refreshed.length === 0) return pushed;
  const checkedMs = (snapshot: InferenceServerSnapshot) =>
    snapshot.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(snapshot.checkedAt);
  let replaced = false;
  const latest = pushed.map((snapshot) => {
    const newer = refreshed.find(
      (candidate) =>
        candidate.id === snapshot.id &&
        candidate.enabled === snapshot.enabled &&
        candidate.baseUrl === snapshot.baseUrl &&
        checkedMs(candidate) > checkedMs(snapshot),
    );
    if (newer === undefined) return snapshot;
    replaced = true;
    return newer;
  });
  return replaced ? latest : pushed;
}

/** Whether `latestInferenceServerSnapshots` kept the pushed snapshot or took a refreshed one. */
export function inferenceServerSnapshotSource(
  snapshot: InferenceServerSnapshot,
  pushed: ReadonlyArray<InferenceServerSnapshot>,
): InferenceServerSnapshotSource {
  return pushed.includes(snapshot) ? "pushed" : "refreshed";
}

const LOOPBACK_HOSTS = new Set(["localhost", "0.0.0.0", "[::1]", "::1"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || hostname.startsWith("127.");
}

/**
 * The name another computer reaches `label`'s computer by: its label when that reads as a host
 * name, else the address of its first non-loopback direct endpoint.
 */
export function inferenceServerOriginHost(
  label: string,
  directEndpoints: ReadonlyArray<{ readonly httpBaseUrl: string }> = [],
): string | null {
  if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*$/i.test(label)) return label;
  for (const endpoint of directEndpoints) {
    try {
      const host = new URL(endpoint.httpBaseUrl).hostname;
      if (!isLoopbackHost(host)) return host;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * A server's address as another computer sees it: loopback names become the origin's host, or
 * null when the origin's host is unknown and the address would point at the wrong computer.
 */
function shareInferenceServerBaseUrl(baseUrl: string, originHost: string | null): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return baseUrl;
  }
  if (!isLoopbackHost(url.hostname)) return baseUrl;
  if (originHost === null) return null;
  url.hostname = originHost;
  return url.toString().replace(/\/+$/, "");
}

export interface InferenceServerOffer {
  readonly id: InferenceServerId;
  readonly name: string;
  readonly baseUrl: string;
  /** The origin keeps a key this computer cannot copy, so it must be entered again. */
  readonly needsKey: boolean;
}

/** Servers on another computer that this one lacks, at the address this one would use. */
export function inferenceServerOffers(
  current: InferenceServers,
  origin: { readonly servers: InferenceServers; readonly host: string | null },
): ReadonlyArray<InferenceServerOffer> {
  const urls = new Set(Object.values(current).map((config) => config.baseUrl));
  const offers: InferenceServerOffer[] = [];
  for (const [id, config] of Object.entries(origin.servers) as Array<
    [InferenceServerId, InferenceServerConfig]
  >) {
    const baseUrl = shareInferenceServerBaseUrl(config.baseUrl, origin.host);
    if (baseUrl === null || id in current || urls.has(baseUrl)) continue;
    offers.push({
      id,
      name: inferenceServerDisplayName(id, config),
      baseUrl,
      // The origin's key arrives redacted, so only whether it has one is known here.
      needsKey: config.apiKey !== "",
    });
  }
  return offers;
}

/** The computer a server runs on: its URL's host, or `computerLabel` when that is loopback. */
export function inferenceServerPlace(baseUrl: string, computerLabel: string): string | null {
  try {
    const host = new URL(baseUrl).hostname;
    return isLoopbackHost(host) ? computerLabel : host;
  } catch {
    return null;
  }
}
