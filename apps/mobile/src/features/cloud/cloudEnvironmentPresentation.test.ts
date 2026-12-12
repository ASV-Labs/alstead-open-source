import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";

import { RELAY_TUNNEL_RELEASED_MESSAGE } from "@t3tools/client-runtime/relay";

import { availableCloudEnvironmentPresentation } from "./cloudEnvironmentPresentation";

function relayStatus(
  status: RelayEnvironmentStatusResponse["status"],
  error?: string,
  traceId?: string,
): RelayEnvironmentStatusResponse {
  return {
    environmentId: EnvironmentId.make("environment-cloud"),
    endpoint: {
      httpBaseUrl: "https://cloud.example.test/",
      wsBaseUrl: "wss://cloud.example.test/ws",
      providerKind: "cloudflare_tunnel",
    },
    status,
    checkedAt: "2026-06-05T16:49:11.000Z",
    ...(error ? { error } : {}),
    ...(traceId ? { traceId } : {}),
  };
}

const NOW = Date.parse("2026-11-08T18:00:00.000Z");

function present(
  input: Partial<Parameters<typeof availableCloudEnvironmentPresentation>[0]> &
    Pick<Parameters<typeof availableCloudEnvironmentPresentation>[0], "availability" | "status">,
) {
  return availableCloudEnvironmentPresentation({
    lastSeenAt: undefined,
    statusError: null,
    statusErrorTraceId: null,
    nowMs: NOW,
    ...input,
  });
}

describe("available cloud environment presentation", () => {
  it("shows an incompatible discovered server before any connection attempt", () => {
    const onlineStatus = relayStatus("online");
    const status = {
      ...onlineStatus,
      descriptor: {
        environmentId: onlineStatus.environmentId,
        label: "Preview server",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "2.0.0",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
        capabilities: { repositoryIdentity: true },
      },
    } satisfies RelayEnvironmentStatusResponse;
    expect(present({ availability: "online", status })).toMatchObject({
      connectionState: "unsupported",
      statusText: "Client not supported",
    });
  });

  it("says Online for a computer the relay reached", () => {
    expect(present({ availability: "online", status: relayStatus("online") })).toMatchObject({
      connectionError: null,
      connectionState: "connected",
      statusText: "Online",
    });
  });

  it("keeps relay status checks distinct from connection attempts", () => {
    expect(present({ availability: "checking", status: null })).toMatchObject({
      connectionError: null,
      connectionState: "available",
      statusText: "Checking…",
    });
  });

  it("says Asleep, without an error, for a computer seen recently", () => {
    const presentation = present({
      availability: "offline",
      status: relayStatus("offline", "Tunnel is unavailable.", "trace-offline"),
      lastSeenAt: "2026-11-08T16:30:00.000Z",
    });
    expect(presentation).toMatchObject({
      computerStatus: { kind: "asleep" },
      connectionError: null,
      connectionErrorTraceId: null,
      connectionState: "available",
    });
    expect(presentation.statusText).toMatch(/^Asleep · last seen /);
  });

  it("says Offline in plain words when the relay has no recent contact", () => {
    expect(
      present({
        availability: "offline",
        status: relayStatus("offline", "Tunnel is unavailable.", "trace-offline"),
      }),
    ).toEqual({
      computerStatus: { kind: "offline", reason: null },
      connectionError: null,
      connectionErrorTraceId: null,
      connectionState: "offline",
      statusText: "Offline",
    });
  });

  it("preserves trace metadata for relay request failures", () => {
    expect(
      present({
        availability: "error",
        status: null,
        statusError: "Could not get relay environment status.",
        statusErrorTraceId: "trace-status",
      }),
    ).toMatchObject({
      connectionError: "Could not get relay environment status.",
      connectionErrorTraceId: "trace-status",
      connectionState: "error",
    });
  });

  it("tells the user to update a host whose idle tunnel was removed, even if seen recently", () => {
    const status = {
      ...relayStatus("offline", "Managed endpoint health request failed.", "trace-released"),
      offlineReason: "tunnel_released",
    } satisfies RelayEnvironmentStatusResponse;
    expect(
      present({ availability: "offline", status, lastSeenAt: "2026-11-08T17:00:00.000Z" }),
    ).toMatchObject({
      connectionState: "error",
      statusText: RELAY_TUNNEL_RELEASED_MESSAGE,
      connectionErrorTraceId: "trace-released",
    });
  });
});
