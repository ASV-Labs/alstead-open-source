import { describe, expect, it } from "vite-plus/test";
import * as OpenApi from "effect/http-api/OpenApi";
import * as Schema from "effect/Schema";

import { RELAY_LIST_ENVIRONMENTS_PATH, relayUnlinkEnvironmentPath } from "./alsteadContract.ts";
import { EnvironmentCloudLinkStateResult } from "./environmentHttp.ts";
import {
  isRelayAuthLinkRefusal,
  RelayApi,
  RelayDeviceRegistrationRequest,
  RelayProtectedError,
} from "./relay.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it.each([
    [23, "Failure"],
    [24, "Success"],
    [37, "Success"],
  ])("enforces the Android minimum without an upper bound (API %i)", (androidApiLevel, result) => {
    expect(decodeDevice({ ...device, platform: "android", androidApiLevel })._tag).toBe(result);
  });

  it("accepts Android tokens without Apple routing and preserves older iOS registrations", () => {
    expect(decodeDevice({ ...device, platform: "android", androidApiLevel: 36 })._tag).toBe(
      "Success",
    );
    expect(decodeDevice({ ...device, platform: "ios", iosMajorVersion: 18 })._tag).toBe("Success");
  });
  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});

const decodeRelayError = Schema.decodeUnknownSync(RelayProtectedError);
const decodeLinkState = Schema.decodeUnknownSync(EnvironmentCloudLinkStateResult);

describe("relay link refusals", () => {
  const authInvalid = {
    _tag: "RelayAuthInvalidError",
    code: "auth_invalid",
    reason: "not_authorized",
    traceId: "trace-1",
  };

  it("decodes a refusal this build doesn't know, and one an older relay never sent", () => {
    // A newer relay's refusal must not turn the whole error into an unrecognized response.
    expect(decodeRelayError({ ...authInvalid, linkRefusal: "link_paused" })).toMatchObject({
      _tag: "RelayAuthInvalidError",
      linkRefusal: "link_paused",
    });
    expect(isRelayAuthLinkRefusal("link_paused")).toBe(false);
    expect(decodeRelayError(authInvalid)).not.toHaveProperty("linkRefusal");
    expect(decodeRelayError({ ...authInvalid, linkRefusal: "link_revoked" })).toMatchObject({
      linkRefusal: "link_revoked",
    });
    expect(isRelayAuthLinkRefusal("link_revoked")).toBe(true);
  });

  it("decodes link state with a refusal kind this build doesn't know", () => {
    const state = decodeLinkState({
      linked: true,
      linkRefusal: { kind: "something-new", reason: "Something new." },
      cloudUserId: "user-1",
      relayUrl: null,
      relayIssuer: null,
      publishAgentActivity: false,
    });
    expect(state.linkRefusal).toEqual({ kind: "something-new", reason: "Something new." });
  });
});

describe("RelayApi security", () => {
  it("describes DPoP access tokens using the HTTP DPoP authorization scheme", () => {
    const document = OpenApi.fromApi(RelayApi);

    expect(document.components.securitySchemes?.relayDpop).toEqual({
      type: "http",
      scheme: "DPoP",
      description: "DPoP-bound access token. Requests must also include the DPoP proof JWT header.",
    });
  });
});

describe("RelayApi and the Alstead contract", () => {
  // Alstead lists and unlinks Workshop computers through these two relay routes. Pin the relay's
  // routes to the contract's paths so a rename on either side fails here.
  const { endpoints } = RelayApi.groups.client;

  it("lists environments at the contract path", () => {
    expect([endpoints.listEnvironments.method, endpoints.listEnvironments.path]).toEqual([
      "GET",
      RELAY_LIST_ENVIRONMENTS_PATH,
    ]);
  });

  it("unlinks an environment at the contract path", () => {
    expect(endpoints.unlinkEnvironment.method).toBe("DELETE");
    expect(endpoints.unlinkEnvironment.path.replace(":environmentId", "env_1")).toBe(
      relayUnlinkEnvironmentPath("env_1"),
    );
  });
});
