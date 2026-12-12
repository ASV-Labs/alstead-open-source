import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import type { Discovery } from "@t3tools/client-runtime/relay";
import {
  orchestrationProtocolCompatibilityError,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { relayOfflineReasonMessage } from "@t3tools/client-runtime/relay";

import { computerStatusText, relayComputerStatus, type ComputerStatus } from "./computerStatus";

export interface AvailableCloudEnvironmentPresentation {
  readonly computerStatus: ComputerStatus;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
  /** Drives the status dot: green online, muted asleep or checking, red offline. */
  readonly connectionState: EnvironmentConnectionPhase;
  readonly statusText: string;
}

/** The relay's view of one computer on the account, as the signed-in list shows it. */
export function relayComputerStatusFor(input: {
  readonly availability: Discovery.RelayEnvironmentAvailability;
  readonly status: RelayEnvironmentStatusResponse | null;
  readonly lastSeenAt: string | undefined;
  readonly statusError: string | null;
  readonly nowMs: number;
}): ComputerStatus {
  return relayComputerStatus({
    availability: input.availability,
    status: input.status,
    lastSeenAt: input.lastSeenAt,
    offlineReason: input.status === null ? null : relayOfflineReasonMessage(input.status),
    error: input.statusError,
    nowMs: input.nowMs,
  });
}

export function availableCloudEnvironmentPresentation(input: {
  readonly availability: Discovery.RelayEnvironmentAvailability;
  readonly status: RelayEnvironmentStatusResponse | null;
  readonly lastSeenAt: string | undefined;
  readonly statusError: string | null;
  readonly statusErrorTraceId: string | null;
  readonly nowMs: number;
}): AvailableCloudEnvironmentPresentation {
  const computerStatus = relayComputerStatusFor(input);
  const statusText = computerStatusText(computerStatus, input.nowMs);
  const compatibilityError =
    input.status?.descriptor === undefined
      ? null
      : orchestrationProtocolCompatibilityError(input.status.descriptor);
  if (compatibilityError !== null) {
    return {
      computerStatus,
      connectionError: compatibilityError.message,
      connectionErrorTraceId: null,
      connectionState: "unsupported",
      statusText: "Client not supported",
    };
  }
  switch (computerStatus.kind) {
    case "online":
      return {
        computerStatus,
        connectionError: null,
        connectionErrorTraceId: null,
        connectionState: "connected",
        statusText,
      };
    case "checking":
    case "asleep":
      return {
        computerStatus,
        connectionError: null,
        connectionErrorTraceId: null,
        connectionState: "available",
        statusText,
      };
    case "offline":
      // A named reason asks the user to do something on that computer.
      return computerStatus.reason === null
        ? {
            computerStatus,
            connectionError: null,
            connectionErrorTraceId: null,
            connectionState: "offline",
            statusText,
          }
        : {
            computerStatus,
            connectionError: computerStatus.reason,
            connectionErrorTraceId: input.status?.traceId ?? null,
            connectionState: "error",
            statusText,
          };
    case "unknown":
      return {
        computerStatus,
        connectionError: computerStatus.error,
        connectionErrorTraceId: input.statusErrorTraceId,
        connectionState: computerStatus.error === null ? "available" : "error",
        statusText,
      };
  }
}
