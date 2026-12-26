/**
 * PersistentResourceGuard — Hardware-agnostic pre-iteration resource protection & dynamic memory
 * admission for Persistent Mode.
 *
 * Design principles:
 * - Zero hardcoded hardware sizes (e.g., never assumes 16 GB, 64 GB, or 128 GB!).
 * - Configurable operating profiles (`background`, `balanced`, `performance`, `overnight`,
 *   `experimental`) preserve proportional system headroom for macOS + interactive development
 *   and prevent unnecessary swapping or model eviction.
 * - Evaluates battery level (`pmset -g batt`), thermal state (`ResourceTelemetry`), memory
 *   pressure (`LocalComputeTelemetry`), swap usage, and dynamic memory headroom.
 *
 * @module persistent/PersistentResourceGuard
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import type { PersistentOperatingProfile, PersistentResourceBudget } from "@alstead/contracts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export interface BatteryStatus {
  readonly onBattery: boolean;
  readonly percent: number | null;
}

export interface HostResourceCheckSnapshot {
  readonly battery: BatteryStatus;
  readonly thermalState: "nominal" | "fair" | "serious" | "critical" | "unknown";
  readonly memoryPressure: "normal" | "warn" | "critical" | "unknown";
  readonly installedMemoryBytes?: number | null | undefined;
  readonly usedSystemMemoryBytes?: number | null | undefined;
  readonly swapUsedBytes?: number | null | undefined;
  readonly estimatedNeededAdditionalBytes?: number | null | undefined;
}

export interface OperatingProfilePolicy {
  readonly profile: PersistentOperatingProfile;
  /** Fraction of installed RAM reserved for OS + interactive dev (never allocated to persistent inference). */
  readonly minReservedSystemFraction: number;
  /** Pause when system memory pressure hits `"warn"` (not only `"critical"`). */
  readonly pauseOnMemoryWarn: boolean;
  /** Maximum swap fraction of installed RAM tolerated before pausing to prevent swap thrashing. */
  readonly maxSwapFractionOfInstalledRam: number;
  /** Maximum concurrent persistent sessions permitted under this profile. */
  readonly maxConcurrentSessions: number;
}

/**
 * Portable, relative operating profiles — scale smoothly across 16 GB laptops, 64 GB desktops,
 * 128 GB unified-memory workstations, and Linux hosts without hardcoding hardware limits.
 */
export const OPERATING_PROFILE_POLICIES: Readonly<
  Record<PersistentOperatingProfile, OperatingProfilePolicy>
> = {
  background: {
    profile: "background",
    minReservedSystemFraction: 0.35,
    pauseOnMemoryWarn: true,
    maxSwapFractionOfInstalledRam: 0.04,
    maxConcurrentSessions: 1,
  },
  balanced: {
    profile: "balanced",
    minReservedSystemFraction: 0.25,
    pauseOnMemoryWarn: false,
    maxSwapFractionOfInstalledRam: 0.08,
    maxConcurrentSessions: 1,
  },
  performance: {
    profile: "performance",
    minReservedSystemFraction: 0.18,
    pauseOnMemoryWarn: false,
    maxSwapFractionOfInstalledRam: 0.12,
    maxConcurrentSessions: 1,
  },
  overnight: {
    profile: "overnight",
    minReservedSystemFraction: 0.15,
    pauseOnMemoryWarn: false,
    maxSwapFractionOfInstalledRam: 0.15,
    maxConcurrentSessions: 1,
  },
  experimental: {
    profile: "experimental",
    minReservedSystemFraction: 0.1,
    pauseOnMemoryWarn: false,
    maxSwapFractionOfInstalledRam: 0.2,
    maxConcurrentSessions: 1,
  },
};

export function resolveOperatingProfilePolicy(
  profile?: PersistentOperatingProfile | undefined,
): OperatingProfilePolicy {
  return OPERATING_PROFILE_POLICIES[profile ?? "balanced"];
}

export interface ResourceGuardVerdict {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly profile: PersistentOperatingProfile;
  readonly estimatedHeadroomBytes: number | null;
}

/** Pure parser for macOS `pmset -g batt` output. */
export function parseMacPmsetBattery(stdout: string): BatteryStatus {
  if (!stdout.trim()) return { onBattery: false, percent: null };
  const onBattery = /Now drawing from 'Battery Power'/i.test(stdout);
  const pctMatch = /(\d{1,3})%/.exec(stdout);
  const percent = pctMatch ? Math.min(100, Math.max(0, Number(pctMatch[1]))) : null;
  return { onBattery, percent };
}

/**
 * Pure parser for Windows PowerShell `Get-CimInstance Win32_Battery` JSON output.
 * CIM `BatteryStatus === 1` indicates discharging (on battery power); 2+ indicates AC / charging.
 */
export function parseWindowsBatteryJson(stdout: string): BatteryStatus {
  const trimmed = stdout.trim();
  if (!trimmed) return { onBattery: false, percent: null };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const batteries = rows.filter(
      (row): row is Record<string, unknown> => row !== null && typeof row === "object",
    );
    if (batteries.length === 0) return { onBattery: false, percent: null };
    const onBattery = batteries.some((b) => Number(b.BatteryStatus) === 1);
    const percents = batteries
      .map((b) => Number(b.EstimatedChargeRemaining))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
    const percent =
      percents.length > 0
        ? Math.round(percents.reduce((sum, n) => sum + n, 0) / percents.length)
        : null;
    return { onBattery, percent };
  } catch {
    return { onBattery: false, percent: null };
  }
}

let cachedBattery: {
  readonly platform: string;
  readonly value: BatteryStatus;
  readonly expiresAtMs: number;
} | null = null;

/** Bounded, 15s-cached host battery check supporting macOS (`pmset`) and Windows (`Win32_Battery`). */
export async function readHostBatteryStatus(platform: string): Promise<BatteryStatus> {
  if (platform !== "darwin" && platform !== "win32") return { onBattery: false, percent: null };
  const now = Date.now();
  if (cachedBattery && cachedBattery.platform === platform && now < cachedBattery.expiresAtMs) {
    return cachedBattery.value;
  }
  try {
    let parsed: BatteryStatus;
    if (platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/bin/pmset", ["-g", "batt"], { timeout: 1_500 });
      parsed = parseMacPmsetBattery(stdout);
    } else {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance -ClassName Win32_Battery | Select-Object BatteryStatus,EstimatedChargeRemaining | ConvertTo-Json -Compress",
        ],
        { timeout: 2_500, windowsHide: true },
      );
      parsed = parseWindowsBatteryJson(stdout);
    }
    cachedBattery = { platform, value: parsed, expiresAtMs: now + 15_000 };
    return parsed;
  } catch {
    const fallback: BatteryStatus = { onBattery: false, percent: null };
    cachedBattery = { platform, value: fallback, expiresAtMs: now + 15_000 };
    return fallback;
  }
}

/**
 * Dynamic memory admission & resource protection check parameterized by operating profile.
 * Preserves proportional OS/interactive headroom and guards against swap thrashing without
 * hardcoding any host RAM capacity.
 */
export function evaluateResourceGuard(
  snapshot: HostResourceCheckSnapshot,
  budget: Pick<
    PersistentResourceBudget,
    "pauseOnLowBattery" | "lowBatteryPercent" | "thermalProtection" | "operatingProfile"
  >,
): ResourceGuardVerdict {
  const policy = resolveOperatingProfilePolicy(budget.operatingProfile);

  let estimatedHeadroomBytes: number | null = null;
  if (
    typeof snapshot.installedMemoryBytes === "number" &&
    snapshot.installedMemoryBytes > 0 &&
    typeof snapshot.usedSystemMemoryBytes === "number"
  ) {
    const reservedBytes = Math.round(
      snapshot.installedMemoryBytes * policy.minReservedSystemFraction,
    );
    const maxAdmissibleUsed = snapshot.installedMemoryBytes - reservedBytes;
    const projectedUsed =
      snapshot.usedSystemMemoryBytes + (snapshot.estimatedNeededAdditionalBytes ?? 0);
    estimatedHeadroomBytes = maxAdmissibleUsed - projectedUsed;
  }

  if (
    budget.pauseOnLowBattery &&
    snapshot.battery.onBattery &&
    snapshot.battery.percent !== null &&
    snapshot.battery.percent < budget.lowBatteryPercent
  ) {
    return {
      allowed: false,
      reason: `Host is on battery power at ${snapshot.battery.percent}% (threshold: ${budget.lowBatteryPercent}%).`,
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  if (
    budget.thermalProtection &&
    (snapshot.thermalState === "serious" || snapshot.thermalState === "critical")
  ) {
    return {
      allowed: false,
      reason: `Host thermal state is "${snapshot.thermalState}"; pausing persistent execution for thermal protection.`,
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  if (snapshot.memoryPressure === "critical") {
    return {
      allowed: false,
      reason:
        "Host unified memory pressure is critical; pausing persistent execution until memory clears.",
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  if (policy.pauseOnMemoryWarn && snapshot.memoryPressure === "warn") {
    return {
      allowed: false,
      reason: `Operating profile "${policy.profile}" pauses on "warn" memory pressure to protect interactive responsiveness.`,
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  if (
    typeof snapshot.installedMemoryBytes === "number" &&
    snapshot.installedMemoryBytes > 0 &&
    typeof snapshot.swapUsedBytes === "number" &&
    snapshot.swapUsedBytes > snapshot.installedMemoryBytes * policy.maxSwapFractionOfInstalledRam
  ) {
    const swapGiB = (snapshot.swapUsedBytes / 1024 ** 3).toFixed(2);
    const capGiB = (
      (snapshot.installedMemoryBytes * policy.maxSwapFractionOfInstalledRam) /
      1024 ** 3
    ).toFixed(2);
    return {
      allowed: false,
      reason: `Swap usage (${swapGiB} GiB) exceeds "${policy.profile}" profile cap (${capGiB} GiB); pausing to avoid swap thrashing and model eviction.`,
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  if (estimatedHeadroomBytes !== null && estimatedHeadroomBytes < 0) {
    const deficitGiB = (Math.abs(estimatedHeadroomBytes) / 1024 ** 3).toFixed(2);
    return {
      allowed: false,
      reason: `Dynamic memory admission denied under "${policy.profile}" profile (reserves ${Math.round(policy.minReservedSystemFraction * 100)}% for OS/interactive work; deficit ${deficitGiB} GiB).`,
      profile: policy.profile,
      estimatedHeadroomBytes,
    };
  }
  return {
    allowed: true,
    reason: null,
    profile: policy.profile,
    estimatedHeadroomBytes,
  };
}
