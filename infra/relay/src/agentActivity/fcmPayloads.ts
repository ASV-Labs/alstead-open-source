import type { RelayAgentActivityAggregateState } from "@alstead/contracts/relay";
import {
  activityPhasePriority,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "./agentActivityAggregate.ts";
import { agentActivityExpiresAt } from "./agentActivityPayloads.ts";

/** Android focuses the priority thread while retaining rows for older clients. */
export function androidActivityData(aggregate: RelayAgentActivityAggregateState | null) {
  const rows = [...(aggregate?.activities ?? [])].sort(
    (a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase),
  );
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((row) => activityPhasePriority(row.phase) === 0).length;
  const failed = rows.some((row) => row.phase === "failed");
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  const lines = rows.map((row) =>
    [row.status, clean(row.threadTitle), clean(row.projectTitle)].join("\t"),
  );
  const hero = rows[0];
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : failed
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAt = Math.max(
    0,
    ...rows.map((row) =>
      row.phase === "completed" || row.phase === "failed"
        ? Date.parse(row.updatedAt) + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
        : agentActivityExpiresAt(row),
    ),
  );
  return {
    active: String(activeCount > 0),
    // Keep the status bar chip short enough to display alongside the app icon.
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: hero?.phase ?? "",
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    // Separate keys avoid double JSON encoding and preserve each expanded row when bounding the payload.
    ...Object.fromEntries(lines.map((line, index) => [`activity_line_${index}`, line])),
    activity_path: rows[0]?.deepLink ?? "/",
    activity_expires_at: String(expiresAt),
  };
}

const FCM_SOFT_BUDGET_BYTES = 3800;
const FCM_HARD_BUDGET_BYTES = 4096;
const FCM_PROTECTED_KEYS = ["t3_kind", "active", "alert_path", "activity_path"] as const;
const FCM_PROTECTED_KEY_SET = new Set<string>(FCM_PROTECTED_KEYS);
const FCM_CORE_OPTIONAL_KEYS = [
  "alert_title",
  "alert_body",
  "alert_id",
  "activity_title",
  "activity_body",
  "activity_phase",
  "activity_active_count",
  "activity_attention_count",
  "activity_expires_at",
  "activity_chip",
  "device_id",
  "user_id",
  "updated_at",
] as const;

function stripControlChars(value: string): string {
  // oxlint-disable-next-line no-control-regex -- intentionally stripping C0/DEL control chars from protected FCM fields.
  return value.replace(/[\x00-\x1f\x7f]/g, "");
}

function fcmKeyDropPriority(key: string): number {
  if (key.startsWith("activity_line_")) {
    const index = Number.parseInt(key.slice("activity_line_".length), 10);
    return Number.isFinite(index) ? -index : 0;
  }
  const coreIndex = FCM_CORE_OPTIONAL_KEYS.indexOf(key as (typeof FCM_CORE_OPTIONAL_KEYS)[number]);
  if (coreIndex === -1) {
    // Unknown extra keys are dropped right after activity lines.
    return 1000;
  }
  // Higher index = dropped earlier among core optional keys.
  return 2000 + (FCM_CORE_OPTIONAL_KEYS.length - 1 - coreIndex);
}

/** Keep Unicode, escaping and grouped alerts within FCM's 4 KB data budget. */
export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  for (const key of FCM_PROTECTED_KEYS) {
    if (key in data && data[key] !== undefined) {
      data[key] = stripControlChars(data[key]!);
    }
  }
  const encoder = new TextEncoder();
  const sizeOf = () => encoder.encode(JSON.stringify(data)).length;
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (sizeOf() > FCM_SOFT_BUDGET_BYTES) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const characters = Array.from(parts[part]!);
    // Five characters would become four plus the ellipsis and never shrink.
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "…";
    data[key] = parts.join("\t");
  }

  // If paths, escaped control chars, or group ids still blow the budget,
  // drop trailing activity rows first, then reset paths and drop alert_group.
  if (sizeOf() > FCM_SOFT_BUDGET_BYTES) {
    const lineKeys = Object.keys(data)
      .filter((key) => key.startsWith("activity_line_"))
      .sort((a, b) => {
        const ai = Number.parseInt(a.slice("activity_line_".length), 10);
        const bi = Number.parseInt(b.slice("activity_line_".length), 10);
        return bi - ai;
      });
    for (const key of lineKeys) {
      if (sizeOf() <= FCM_SOFT_BUDGET_BYTES) break;
      delete data[key];
    }
  }

  for (const pathKey of ["alert_path", "activity_path"] as const) {
    if (sizeOf() <= FCM_SOFT_BUDGET_BYTES) break;
    if (pathKey in data && data[pathKey] !== "/") {
      data[pathKey] = "/";
    }
  }

  if (sizeOf() > FCM_SOFT_BUDGET_BYTES && "alert_group" in data) {
    delete data.alert_group;
  }

  // Hard ceiling safety net for extreme escaping or huge key counts.
  if (sizeOf() > FCM_HARD_BUDGET_BYTES) {
    const shrinkableKeys = Object.keys(data).filter((key) => !FCM_PROTECTED_KEY_SET.has(key));
    while (sizeOf() > FCM_HARD_BUDGET_BYTES && shrinkableKeys.length > 0) {
      shrinkableKeys.sort(
        (a, b) =>
          encoder.encode(JSON.stringify(data[b]!)).length -
          encoder.encode(JSON.stringify(data[a]!)).length,
      );
      const key = shrinkableKeys[0]!;
      if (data[key]!.length === 0) {
        shrinkableKeys.shift();
        continue;
      }
      const chars = Array.from(data[key]!);
      if (chars.length <= 1) {
        data[key] = "";
        shrinkableKeys.shift();
      } else {
        data[key] = chars.slice(0, Math.floor(chars.length * 0.5)).join("");
      }
    }

    // If shrinking all non-protected values to "" still exceeds the hard limit
    // (e.g. hundreds of extra keys), drop lowest-priority optional keys.
    if (sizeOf() > FCM_HARD_BUDGET_BYTES) {
      const droppableKeys = Object.keys(data)
        .filter((key) => !FCM_PROTECTED_KEY_SET.has(key))
        .sort((a, b) => fcmKeyDropPriority(a) - fcmKeyDropPriority(b));
      for (const key of droppableKeys) {
        if (sizeOf() <= FCM_HARD_BUDGET_BYTES) break;
        delete data[key];
      }
    }

    // Last resort: shrink protected key values if they alone exceed 4,096 bytes.
    for (const key of ["alert_path", "activity_path", "active", "t3_kind"] as const) {
      if (!(key in data)) continue;
      while (sizeOf() > FCM_HARD_BUDGET_BYTES && data[key]!.length > 0) {
        const chars = Array.from(data[key]!);
        data[key] =
          chars.length <= 1 ? "" : chars.slice(0, Math.floor(chars.length * 0.5)).join("");
      }
    }
  }

  return data;
}
