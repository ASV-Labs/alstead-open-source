import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { DesktopEnvironmentBootstrapSchema, DesktopSshEnvironmentTargetSchema } from "./ipc.ts";

describe("DesktopEnvironmentBootstrapSchema", () => {
  const decode = Schema.decodeUnknownSync(DesktopEnvironmentBootstrapSchema);

  it("preserves the concrete running distro separately from the backend id", () => {
    expect(
      decode({
        id: "wsl:default",
        label: "WSL (Ubuntu)",
        runningDistro: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:3774/",
        wsBaseUrl: "ws://127.0.0.1:3774/",
      }),
    ).toEqual({
      id: "wsl:default",
      label: "WSL (Ubuntu)",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:3774/",
      wsBaseUrl: "ws://127.0.0.1:3774/",
    });
  });

  it("allows non-running and non-WSL bootstraps to report no running distro", () => {
    expect(
      decode({
        id: "primary",
        label: "Windows",
        runningDistro: null,
        httpBaseUrl: null,
        wsBaseUrl: null,
      }).runningDistro,
    ).toBeNull();
  });
});

describe("DesktopSshEnvironmentTargetSchema", () => {
  const decode = Schema.decodeUnknownSync(DesktopSshEnvironmentTargetSchema);

  it("accepts safe ssh host targets", () => {
    expect(
      decode({
        alias: "devbox",
        hostname: "devbox.example.com",
        username: "jordan",
        port: 2222,
      }),
    ).toEqual({
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "jordan",
      port: 2222,
    });

    expect(
      decode({
        alias: "prod-1",
        hostname: "10.0.0.5",
        username: null,
        port: null,
      }),
    ).toEqual({
      alias: "prod-1",
      hostname: "10.0.0.5",
      username: null,
      port: null,
    });
  });

  it.each([
    "-oProxyCommand=id",
    "-oProxyCommand=sh -c id",
    "devbox -oProxyCommand=id",
    "devbox\n-oProxyCommand=id",
    "devbox\x00evil",
    "devbox\tfoo",
    "",
  ])("rejects unsafe alias, hostname, or username value %j", (badValue) => {
    expect(() =>
      decode({ alias: badValue, hostname: "devbox.example.com", username: null, port: null }),
    ).toThrow();
    expect(() =>
      decode({ alias: "devbox", hostname: badValue, username: null, port: null }),
    ).toThrow();
    expect(() =>
      decode({ alias: "devbox", hostname: "devbox.example.com", username: badValue, port: null }),
    ).toThrow();
  });
});
