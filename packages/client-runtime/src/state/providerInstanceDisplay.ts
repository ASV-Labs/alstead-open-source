/**
 * How a configured provider instance presents itself in a client: its label,
 * its accent color, and whether its icon carries the account badge. Shared by
 * web and mobile so both clients name and badge the same instance identically.
 *
 * @module providerInstanceDisplay
 */
import {
  defaultInstanceIdForDriver,
  type InferenceServerSnapshot,
  type InferenceServerStatus,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";

/**
 * Title-case a slug: splits on `_` / `-` and camelCase boundaries, so
 * `codex_personal` becomes "Codex Personal" and `myCustomInstance` becomes
 * "My Custom Instance".
 */
export function humanizeSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Resolve an instance's label with a tiered priority:
 *
 *   1. A snapshot `displayName` that differs from the driver's brand label —
 *      the server has explicitly named this instance, trust it.
 *   2. For non-default instances, a humanized `instanceId` — the server fell
 *      back to the driver-level label (the same for every instance of that
 *      kind), so the slug is what keeps "Codex" and "Codex Personal" apart.
 *   3. The snapshot's `displayName`, or the brand label from contracts.
 */
export function resolveProviderInstanceDisplayName(
  snapshot: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const trimmedSnapshotName = snapshot.displayName?.trim();
  const kindLabel = PROVIDER_DISPLAY_NAMES[snapshot.driver] ?? humanizeSlug(snapshot.driver);
  if (trimmedSnapshotName && trimmedSnapshotName !== kindLabel) return trimmedSnapshotName;
  if (snapshot.instanceId !== defaultInstanceIdForDriver(snapshot.driver)) {
    const humanized = humanizeSlug(snapshot.instanceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmedSnapshotName || kindLabel;
}

/**
 * Turn a display name into up to two initials for the badge: the first two
 * characters of a single word, or the first character of each of the first
 * two words. Iterates by code point so an emoji never splits into surrogates.
 */
export function providerInstanceInitials(label: string): string {
  const words = label.replace(/[_-]+/g, " ").split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return Array.from(words[0]!).slice(0, 2).join("").toUpperCase();
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
    .join("");
}

/** Only `#rrggbb` accent colors render; anything else is treated as unset. */
export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

/**
 * Whether an instance's icon carries the account badge: accent color set, or
 * several instances sharing a provider so the brand glyph alone is ambiguous.
 * ACP agents have distinct glyphs even though they share the registry driver.
 * Shared by the composer trigger, the picker rail, and sidebar/thread rows.
 */
export function shouldShowInstanceBadge(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly accentColor?: string | undefined;
    readonly acpRegistryAgentId?: string | undefined;
  },
  entries: Iterable<{
    readonly driverKind: ProviderDriverKind;
    readonly acpRegistryAgentId?: string | undefined;
  }>,
): boolean {
  if (entry.accentColor) return true;
  let sharedProviderCount = 0;
  for (const candidate of entries) {
    if (candidate.driverKind !== entry.driverKind) continue;
    if (
      entry.driverKind === "acpRegistry" &&
      candidate.acpRegistryAgentId !== entry.acpRegistryAgentId
    ) {
      continue;
    }
    if (++sharedProviderCount > 1) return true;
  }
  return false;
}

export const INFERENCE_SERVER_STATUS_LABELS: Readonly<Record<InferenceServerStatus, string>> = {
  checking: "Checking",
  ready: "Ready",
  unreachable: "Unreachable",
  error: "Error",
};

/**
 * Where an instance's models run: "Pi · Local" for a local instance, followed by its linked model
 * server and that server's status when it has one ("Pi · Local · rtx · Ready"). An instance linked
 * to a server without counting as local, such as one at a public address, names only the server.
 */
export function providerInstanceInferenceLabel(
  displayName: string,
  snapshot: Pick<ServerProvider, "inference" | "inferenceServerId">,
  inferenceServers: ReadonlyArray<InferenceServerSnapshot> | null | undefined,
): string {
  const server =
    snapshot.inferenceServerId === undefined
      ? undefined
      : inferenceServers?.find((candidate) => candidate.id === snapshot.inferenceServerId);
  const name = snapshot.inference === "local" ? `${displayName} · Local` : displayName;
  if (!server) return name;
  const status = server.enabled ? INFERENCE_SERVER_STATUS_LABELS[server.status] : "Off";
  return `${name} · ${server.displayName} · ${status}`;
}

export interface InferenceModelNotServed {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  /** What the server serves now, to switch to. */
  readonly served: ReadonlyArray<string>;
}

/**
 * A model a linked instance is set to run that its server, checked and ready, doesn't list. A
 * server that is off, being checked or down says nothing about its models, so that is not reported.
 * Like the server, a model counts as served when its slug is a listed id or ends with `/<id>`.
 */
export function inferenceModelNotServed(input: {
  readonly serverId: string | undefined;
  readonly modelSlug: string;
  readonly servers: Readonly<Record<string, { readonly enabled: boolean }>>;
  readonly snapshots: ReadonlyArray<InferenceServerSnapshot>;
}): InferenceModelNotServed | null {
  const { serverId, modelSlug } = input;
  if (serverId === undefined || modelSlug === "") return null;
  const snapshot = input.snapshots.find((candidate) => candidate.id === serverId);
  if (
    input.servers[serverId]?.enabled !== true ||
    snapshot?.status !== "ready" ||
    snapshot.models.length === 0
  ) {
    return null;
  }
  const served = snapshot.models.map((model) => model.id);
  if (served.some((id) => modelSlug === id || modelSlug.endsWith(`/${id}`))) return null;
  return { id: serverId, name: snapshot.displayName, model: modelSlug, served };
}

const SERVED_MODELS_SHOWN = 3;

/** "a, b, c and 2 more" */
export function describeServedModels(served: ReadonlyArray<string>): string {
  const shown = served.slice(0, SERVED_MODELS_SHOWN).join(", ");
  return served.length > SERVED_MODELS_SHOWN
    ? `${shown} and ${served.length - SERVED_MODELS_SHOWN} more`
    : shown;
}
