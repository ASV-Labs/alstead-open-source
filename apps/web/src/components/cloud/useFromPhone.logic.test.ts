import { describe, expect, it } from "vite-plus/test";

import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  keepAwakeNote,
  phoneAccessLinkIntent,
  phoneAccessStatusLabel,
  resolveUseFromPhoneStatus,
  type UseFromPhoneStatusInput,
} from "./useFromPhone.logic.ts";

const since = "2026-11-08T02:00:00.000Z";
const decodeLinkState = Schema.decodeUnknownSync(EnvironmentCloudLinkStateResult);

const base: UseFromPhoneStatusInput = {
  loaded: true,
  linkedForPhone: false,
  tunnel: undefined,
  turningOn: false,
  operationError: null,
  readError: null,
};

describe("resolveUseFromPhoneStatus", () => {
  it("is reachable only while the server reports the tunnel connected", () => {
    expect(resolveUseFromPhoneStatus(base)).toEqual({ kind: "off" });
    expect(
      resolveUseFromPhoneStatus({
        ...base,
        linkedForPhone: true,
        tunnel: { state: "connected", since },
      }),
    ).toEqual({ kind: "reachable" });
  });

  it("shows connecting while the tunnel starts or reconnects", () => {
    for (const state of ["starting", "reconnecting"] as const) {
      const status = resolveUseFromPhoneStatus({
        ...base,
        linkedForPhone: true,
        tunnel: { state, since },
      });
      expect(status).toEqual({ kind: "connecting", phase: state });
      expect(phoneAccessStatusLabel(status)).toBe("Connecting…");
    }
  });

  it("names the tunnel's problem when it failed", () => {
    const status = resolveUseFromPhoneStatus({
      ...base,
      linkedForPhone: true,
      tunnel: { state: "failed", reason: "The tunnel connector couldn't start.", since },
    });
    expect(phoneAccessStatusLabel(status)).toBe("Problem: The tunnel connector couldn't start.");
  });

  it("reads a tunnel state from a newer server as connecting, never reachable", () => {
    const linkState = decodeLinkState({
      linked: true,
      cloudUserId: "user-1",
      relayUrl: "https://relay.test",
      relayIssuer: "https://relay.test",
      managedTunnelActive: true,
      managedTunnelConnection: { state: "something-new", since },
      publishAgentActivity: false,
    });
    const status = resolveUseFromPhoneStatus({
      ...base,
      linkedForPhone: true,
      tunnel: linkState.managedTunnelConnection,
    });
    expect(status.kind).toBe("connecting");
    expect(phoneAccessStatusLabel(status)).toBe("Connecting…");
  });

  it("does not claim reachable when the server can't report tunnel health", () => {
    const status = resolveUseFromPhoneStatus({ ...base, linkedForPhone: true });
    expect(status).toEqual({ kind: "on" });
  });

  it("does not claim off before the link state is read", () => {
    expect(resolveUseFromPhoneStatus({ ...base, loaded: false })).toEqual({ kind: "checking" });
  });

  it("shows connecting while turning on, even over a stale error", () => {
    expect(
      resolveUseFromPhoneStatus({ ...base, turningOn: true, operationError: "Earlier failure" }),
    ).toEqual({ kind: "connecting", phase: "linking" });
  });

  it("names the reason for a failed change before the stored state", () => {
    expect(
      resolveUseFromPhoneStatus({
        ...base,
        linkedForPhone: true,
        operationError: "This account has reached its computer limit.",
      }),
    ).toEqual({ kind: "problem", reason: "This account has reached its computer limit." });
  });

  it("shows off with the reason once the relay removed this computer's link", () => {
    // What a server reports after the relay answered that the link is gone.
    const linkState = decodeLinkState({
      linked: false,
      unlinkedReason: "This computer was removed from your Alstead account.",
      cloudUserId: null,
      relayUrl: null,
      relayIssuer: null,
      managedTunnelActive: false,
      publishAgentActivity: false,
    });
    const status = resolveUseFromPhoneStatus({
      ...base,
      linkedForPhone: linkState.managedTunnelActive ?? linkState.linked,
      tunnel: linkState.managedTunnelConnection,
      unlinkedReason: linkState.unlinkedReason,
    });
    expect(status).toEqual({
      kind: "off",
      reason: "This computer was removed from your Alstead account.",
    });
    expect(phoneAccessStatusLabel(status)).toBe("Off");
    // Keep-awake follows the same state, so the hold is released.
    expect(phoneAccessLinkIntent(linkState)).toBe(false);
  });

  // What a server reports while the relay refuses the link it kept.
  const refusedLinkState = (linkRefusal: { kind: string; reason: string }) =>
    decodeLinkState({
      linked: true,
      linkRefusal,
      cloudUserId: "user-1",
      relayUrl: "https://relay.test",
      relayIssuer: "https://relay.test",
      managedTunnelActive: true,
      managedTunnelConnection: { state: "reconnecting", since },
      publishAgentActivity: false,
    });
  const statusFor = (linkState: EnvironmentCloudLinkStateResult) =>
    resolveUseFromPhoneStatus({
      ...base,
      linkedForPhone: linkState.managedTunnelActive ?? linkState.linked,
      tunnel: linkState.managedTunnelConnection,
      unlinkedReason: linkState.unlinkedReason,
      linkRefusal: linkState.linkRefusal,
    });

  it("shows paused, still linked, while the plan doesn't include phone access", () => {
    const linkState = refusedLinkState({
      kind: "allowance_denied",
      reason: "Your Alstead plan doesn't include phone access right now.",
    });
    const status = statusFor(linkState);
    expect(status).toEqual({
      kind: "paused",
      reason: "Your Alstead plan doesn't include phone access right now.",
    });
    expect(phoneAccessStatusLabel(status)).toBe("Paused");
    // The phone can't use the link, so nothing keeps the computer awake for it.
    expect(phoneAccessLinkIntent(linkState)).toBe(false);
  });

  it("asks to check the clock when the relay rejected this computer's proof", () => {
    const linkState = refusedLinkState({
      kind: "proof_rejected",
      reason: "Check this computer's date and time.",
    });
    expect(phoneAccessStatusLabel(statusFor(linkState))).toBe(
      "Problem: Check this computer's date and time.",
    );
    // Still linked and wanted: keep-awake follows the link as for any other problem.
    expect(phoneAccessLinkIntent(linkState)).toBe(true);
    // A tunnel connected right now is reachable whatever the last relay answer was.
    expect(
      statusFor({ ...linkState, managedTunnelConnection: { state: "connected", since } }),
    ).toEqual({ kind: "reachable" });
  });

  it("reads a refusal from a newer server as a problem that keeps the computer awake", () => {
    const linkState = refusedLinkState({ kind: "something-new", reason: "Something new." });
    expect(phoneAccessStatusLabel(statusFor(linkState))).toBe("Problem: Something new.");
    expect(phoneAccessLinkIntent(linkState)).toBe(true);
  });

  it("reports a failed read as a problem rather than off", () => {
    const status = resolveUseFromPhoneStatus({ ...base, loaded: false, readError: "Timed out." });
    expect(status.kind).toBe("problem");
    expect(status.kind === "problem" && status.reason).toContain("Timed out.");
  });
});

describe("phoneAccessLinkIntent", () => {
  const linked: EnvironmentCloudLinkStateResult = {
    linked: true,
    cloudUserId: "user-1",
    relayUrl: "https://relay.test",
    relayIssuer: "https://relay.test",
    managedTunnelActive: true,
    publishAgentActivity: false,
  };

  it("keeps holding while linked, whatever the tunnel is doing", () => {
    for (const state of ["starting", "connected", "reconnecting", "failed"] as const) {
      expect(phoneAccessLinkIntent({ ...linked, managedTunnelConnection: { state, since } })).toBe(
        true,
      );
    }
  });

  it("lets go once Use from your phone is off, and waits while the state is unread", () => {
    expect(phoneAccessLinkIntent({ ...linked, managedTunnelActive: false })).toBe(false);
    expect(phoneAccessLinkIntent(null)).toBeNull();
  });
});

describe("keepAwakeNote", () => {
  it("says what is happening only when keep-awake is wanted and reported", () => {
    const state = { onAC: true, holding: true };
    expect(keepAwakeNote({ state, keepAwake: false, computerNoun: "Mac" })).toBeNull();
    expect(keepAwakeNote({ state: null, keepAwake: true, computerNoun: "Mac" })).toBeNull();
    expect(keepAwakeNote({ state, keepAwake: true, computerNoun: "Mac" })).toBe(
      "Keeping this Mac awake now.",
    );
    expect(
      keepAwakeNote({
        state: { onAC: false, holding: false },
        keepAwake: true,
        computerNoun: "computer",
      }),
    ).toContain("On battery");
  });
});
