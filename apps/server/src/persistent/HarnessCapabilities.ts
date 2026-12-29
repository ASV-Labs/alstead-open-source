// @effect-diagnostics globalDate:off
/**
 * Harness Capability Matrix, Local Execution Policy enforcement, and exact deadline clock rules.
 *
 * Fail-closed design:
 * - Only harnesses certified against enforcement and recovery tests are allowed to execute.
 * - Loopback URL alone is NOT proof of local inference; endpoints must be explicitly approved
 *   and match a registered local server configuration.
 * - Internet research permission is strictly separated from external AI inference permission.
 *
 * @module persistent/HarnessCapabilities
 */
import {
  PersistentModeError,
  type PersistentDeadlineAccounting,
  type PersistentExecutionPolicy,
  type PersistentHarnessCapability,
  type PersistentHarnessId,
  type PersistentPermissions,
} from "@alstead/contracts";
import * as Effect from "effect/Effect";

export const PERSISTENT_HARNESS_CAPABILITY_MATRIX: ReadonlyArray<PersistentHarnessCapability> = [
  {
    harnessId: "local_gateway",
    certified: true,
    supportedPolicies: ["offline", "local_with_web"],
    enforcesToolConfinement: true,
    enforcesActiveDeadlineAbort: true,
    enforcesLocalOnlyInference: true,
    supportsCrashRecovery: true,
    notes:
      "Phase 1A certified local harness: routes exclusively through approved local inference endpoint with strict tool confinement, active-iteration abort, and SQLite lease/checkpoint recovery.",
  },
  {
    harnessId: "opencode",
    certified: false,
    supportedPolicies: [],
    enforcesToolConfinement: false,
    enforcesActiveDeadlineAbort: false,
    enforcesLocalOnlyInference: false,
    supportsCrashRecovery: false,
    notes: "Uncertified (Phase 1C): fails closed until tool confinement and recovery tests pass.",
  },
  {
    harnessId: "codex",
    certified: false,
    supportedPolicies: [],
    enforcesToolConfinement: false,
    enforcesActiveDeadlineAbort: false,
    enforcesLocalOnlyInference: false,
    supportsCrashRecovery: false,
    notes: "Uncertified (Phase 1C): fails closed until tool confinement and recovery tests pass.",
  },
  {
    harnessId: "claude",
    certified: false,
    supportedPolicies: [],
    enforcesToolConfinement: false,
    enforcesActiveDeadlineAbort: false,
    enforcesLocalOnlyInference: false,
    supportsCrashRecovery: false,
    notes: "Uncertified (Phase 1C): fails closed until tool confinement and recovery tests pass.",
  },
  {
    harnessId: "pi",
    certified: false,
    supportedPolicies: [],
    enforcesToolConfinement: false,
    enforcesActiveDeadlineAbort: false,
    enforcesLocalOnlyInference: false,
    supportsCrashRecovery: false,
    notes: "Uncertified (Phase 1C): fails closed until tool confinement and recovery tests pass.",
  },
  {
    harnessId: "acp",
    certified: false,
    supportedPolicies: [],
    enforcesToolConfinement: false,
    enforcesActiveDeadlineAbort: false,
    enforcesLocalOnlyInference: false,
    supportsCrashRecovery: false,
    notes: "Uncertified (Phase 1C): fails closed until tool confinement and recovery tests pass.",
  },
];

export function getHarnessCapability(
  harnessId: PersistentHarnessId,
): PersistentHarnessCapability | undefined {
  return PERSISTENT_HARNESS_CAPABILITY_MATRIX.find((entry) => entry.harnessId === harnessId);
}

/**
 * Normalizes an endpoint URL for strict equality comparison against approved endpoints.
 * Refuses credentials, query strings, fragments, and non-HTTP(S) schemes.
 */
export function normalizeApprovedEndpointUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${normalizedPath}`;
  } catch {
    return null;
  }
}

export interface PolicyValidationInput {
  readonly harnessId: PersistentHarnessId;
  readonly executionPolicy: PersistentExecutionPolicy;
  readonly approvedEndpointUrl: string;
  readonly registeredServerUrl: string | null;
  readonly registeredServerEnabled: boolean;
  readonly registeredServerOnThisComputer: boolean;
  readonly permissions: PersistentPermissions;
}

/**
 * Fail-closed validation of harness certification, local execution policy, endpoint approval,
 * and separated internet-research vs external-inference permissions.
 */
export function validateExecutionPolicyAndHarness(
  input: PolicyValidationInput,
): Effect.Effect<string, PersistentModeError> {
  return Effect.gen(function* () {
    const capability = getHarnessCapability(input.harnessId);
    if (capability === undefined || !capability.certified) {
      return yield* new PersistentModeError({
        code: "uncertified_harness",
        message: `Harness "${input.harnessId}" is not certified for Persistent Mode execution. Certified harnesses: ${PERSISTENT_HARNESS_CAPABILITY_MATRIX.filter(
          (c) => c.certified,
        )
          .map((c) => c.harnessId)
          .join(", ")}.`,
      });
    }

    if (input.executionPolicy === "hybrid_external") {
      return yield* new PersistentModeError({
        code: "policy_violation",
        message:
          'Execution policy "hybrid_external" (bounded external consultation) is not enabled in Phase 1A. Use "offline" or "local_with_web".',
      });
    }

    if (!capability.supportedPolicies.includes(input.executionPolicy)) {
      return yield* new PersistentModeError({
        code: "policy_violation",
        message: `Harness "${input.harnessId}" does not support execution policy "${input.executionPolicy}".`,
      });
    }

    if (input.permissions.allowExternalInference) {
      return yield* new PersistentModeError({
        code: "policy_violation",
        message:
          "External AI inference is prohibited under local execution policies in Phase 1A. Disable allowExternalInference.",
      });
    }

    if (input.executionPolicy === "offline" && input.permissions.allowInternetResearch) {
      return yield* new PersistentModeError({
        code: "policy_violation",
        message:
          'Execution policy "offline" prohibits internet research. Use "local_with_web" to explicitly authorize web retrieval while keeping AI inference local.',
      });
    }

    const normalizedApproved = normalizeApprovedEndpointUrl(input.approvedEndpointUrl);
    if (normalizedApproved === null) {
      return yield* new PersistentModeError({
        code: "endpoint_unapproved",
        message: `Invalid approved inference endpoint URL: "${input.approvedEndpointUrl}".`,
      });
    }

    if (input.registeredServerUrl === null || !input.registeredServerEnabled) {
      return yield* new PersistentModeError({
        code: "endpoint_unapproved",
        message:
          "Persistent Mode requires an explicitly registered and enabled local inference server. A loopback URL alone is insufficient.",
      });
    }

    const normalizedRegistered = normalizeApprovedEndpointUrl(input.registeredServerUrl);
    if (normalizedRegistered === null || normalizedRegistered !== normalizedApproved) {
      return yield* new PersistentModeError({
        code: "endpoint_unapproved",
        message: `Approved endpoint "${normalizedApproved}" does not match registered server endpoint "${normalizedRegistered ?? "invalid"}".`,
      });
    }

    if (!input.registeredServerOnThisComputer) {
      return yield* new PersistentModeError({
        code: "endpoint_unapproved",
        message: `Registered inference server "${normalizedRegistered}" is not attested as local to this computer.`,
      });
    }

    return normalizedApproved;
  });
}

/**
 * Exact deadline calculation across pauses, system sleep, outages, verification, and restarts:
 * - `wall_clock`: `deadlineAt` never shifts during pauses, sleep, outages, or verification.
 * - `active_runtime`: explicit pause/outage duration (`pausedDeltaMs`) extends `deadlineAt`
 *   on resume; active execution and verification ALWAYS count against the deadline.
 */
export function computeResumedDeadlineIso(input: {
  readonly currentDeadlineIso: string;
  readonly pausedAtIso: string | null;
  readonly resumedAtMs: number;
  readonly accounting: PersistentDeadlineAccounting;
}): { readonly nextDeadlineIso: string; readonly addedPausedMs: number } {
  const pausedAtMs = input.pausedAtIso ? Date.parse(input.pausedAtIso) : Number.NaN;
  const addedPausedMs =
    Number.isFinite(pausedAtMs) && input.resumedAtMs > pausedAtMs
      ? Math.floor(input.resumedAtMs - pausedAtMs)
      : 0;

  if (input.accounting === "wall_clock" || addedPausedMs <= 0) {
    return { nextDeadlineIso: input.currentDeadlineIso, addedPausedMs };
  }

  const currentDeadlineMs = Date.parse(input.currentDeadlineIso);
  if (!Number.isFinite(currentDeadlineMs)) {
    return { nextDeadlineIso: input.currentDeadlineIso, addedPausedMs };
  }
  return {
    nextDeadlineIso: new Date(currentDeadlineMs + addedPausedMs).toISOString(),
    addedPausedMs,
  };
}

export function computePacingPhase(input: {
  readonly startedAtIso: string;
  readonly deadlineAtIso: string;
  readonly nowMs: number;
  readonly currentIteration: number;
  readonly maxIterations: number;
}): {
  readonly phase: "explore" | "converge" | "wrap_up";
  readonly remainingMs: number;
  readonly expired: boolean;
} {
  const startedMs = Date.parse(input.startedAtIso);
  const deadlineMs = Date.parse(input.deadlineAtIso);
  const remainingMs = Math.max(0, Math.floor(deadlineMs - input.nowMs));
  const expired = Number.isFinite(deadlineMs) && input.nowMs >= deadlineMs;
  const totalWindowMs = Math.max(1, deadlineMs - startedMs);
  const ratio = remainingMs / totalWindowMs;
  const remainingIters = input.maxIterations - input.currentIteration;

  if (expired || ratio <= 0.15 || remainingIters <= 1) {
    return { phase: "wrap_up", remainingMs, expired };
  }
  if (ratio <= 0.35 || remainingIters <= 3) {
    return { phase: "converge", remainingMs, expired };
  }
  return { phase: "explore", remainingMs, expired };
}
