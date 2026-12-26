import { assert, describe, it } from "vite-plus/test";

import {
  legacyHavenHomePath,
  readWorkshopHomeFromEnv,
  resolveDefaultWorkshopHome,
} from "./havenHome.ts";

const joinPath = (first: string, ...segments: string[]) => [first, ...segments].join("/");

describe("readWorkshopHomeFromEnv", () => {
  it("prefers ALSTEAD_WORKSHOP_HOME over HAVEN_HOME and ALSTEAD_HOME", () => {
    assert.equal(
      readWorkshopHomeFromEnv({
        ALSTEAD_WORKSHOP_HOME: "/data/workshop",
        HAVEN_HOME: "/data/haven",
        ALSTEAD_HOME: "/data/t3",
      }),
      "/data/workshop",
    );
  });

  it("falls back to HAVEN_HOME, then ALSTEAD_HOME", () => {
    assert.equal(
      readWorkshopHomeFromEnv({ HAVEN_HOME: "/data/haven", ALSTEAD_HOME: "/data/t3" }),
      "/data/haven",
    );
    assert.equal(readWorkshopHomeFromEnv({ ALSTEAD_HOME: "/data/t3" }), "/data/t3");
  });

  it("skips blank values and trims the one it returns", () => {
    assert.equal(
      readWorkshopHomeFromEnv({ ALSTEAD_WORKSHOP_HOME: "  ", HAVEN_HOME: " /data/haven " }),
      "/data/haven",
    );
    assert.equal(
      readWorkshopHomeFromEnv({ ALSTEAD_WORKSHOP_HOME: "", ALSTEAD_HOME: " " }),
      undefined,
    );
    assert.equal(readWorkshopHomeFromEnv({}), undefined);
  });
});

describe("resolveDefaultWorkshopHome", () => {
  it("keeps using an existing ~/.haven", () => {
    assert.equal(
      resolveDefaultWorkshopHome({
        homeDirectory: "/Users/dev",
        joinPath,
        legacyHomeExists: true,
      }),
      "/Users/dev/.haven",
    );
  });

  it("uses ~/.alstead/workshop for a new install", () => {
    assert.equal(
      resolveDefaultWorkshopHome({
        homeDirectory: "/Users/tester",
        joinPath,
        legacyHomeExists: false,
      }),
      "/Users/tester/.alstead/workshop",
    );
  });

  it("names ~/.haven as the legacy home to check", () => {
    assert.equal(legacyHavenHomePath("/home/alice", joinPath), "/home/alice/.haven");
  });
});
