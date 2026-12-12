import { assert, describe, it } from "vite-plus/test";

import { resolveAuthBranch, verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

const alsteadPreload = `
  const electron = require("electron");
  electron.contextBridge.exposeInMainWorld("alsteadAuthBridge", {
    getToken: () => electron.ipcRenderer.invoke("alstead-connect-auth", "token"),
    signIn: () => electron.ipcRenderer.invoke("alstead-connect-auth", "signin"),
    signOut: () => electron.ipcRenderer.invoke("alstead-connect-auth", "signout"),
    cancel: () => electron.ipcRenderer.invoke("alstead-connect-auth", "cancel"),
  });
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    pickFolder: () => undefined,
  });
`;

describe("desktop preload bundle verifier auth branches", () => {
  it("picks the branch from T3CODE_ALSTEAD_AUTH_URL", () => {
    assert.equal(resolveAuthBranch({}), "none");
    assert.equal(resolveAuthBranch({ T3CODE_ALSTEAD_AUTH_URL: "  " }), "none");
    assert.equal(
      resolveAuthBranch({ T3CODE_ALSTEAD_AUTH_URL: "https://alstead.example.test" }),
      "alstead",
    );
  });

  it("accepts the Alstead build with alsteadAuthBridge", () => {
    assert.doesNotThrow(() => verifyPreloadBundle(alsteadPreload, { authBranch: "alstead" }));
  });

  it("rejects an Alstead build without alsteadAuthBridge", () => {
    assert.throws(
      () => verifyPreloadBundle(validPreload, { authBranch: "alstead" }),
      /missing executable APIs: alsteadAuthBridge exposure/,
    );
  });

  it("rejects an alsteadAuthBridge method that is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          alsteadPreload.replace(
            'signIn: () => electron.ipcRenderer.invoke("alstead-connect-auth", "signin"),',
            "signIn: undefined,",
          ),
          { authBranch: "alstead" },
        ),
      /alsteadAuthBridge\.signIn/,
    );
  });

  it("accepts a build without cloud auth that exposes only desktopBridge", () => {
    assert.doesNotThrow(() => verifyPreloadBundle(validPreload, { authBranch: "none" }));
  });

  it("flags an Alstead bundle checked as a build without cloud auth", () => {
    assert.throws(
      () => verifyPreloadBundle(alsteadPreload, { authBranch: "none" }),
      /exposes alsteadAuthBridge but a build without cloud auth was expected/,
    );
  });

  it("rejects any other exposed global, such as a leftover SDK bridge", () => {
    const leftoverBridge = `
      electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});`;
    for (const [authBranch, preload] of [
      ["none", validPreload],
      ["alstead", alsteadPreload],
    ]) {
      assert.throws(
        () => verifyPreloadBundle(`${preload}${leftoverBridge}`, { authBranch }),
        /unexpected globals: __clerk_internal_electron_passkeys/,
      );
    }
  });

  it("rejects an unknown branch", () => {
    assert.throws(
      () => verifyPreloadBundle(validPreload, { authBranch: "okta" }),
      /Unknown auth branch/,
    );
  });
});

describe("desktop preload bundle verifier", () => {
  it("runs a preload that touches window, document and webFrame (macOS window-control inset)", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(
        `${validPreload}
        const { webFrame } = require("electron");
        const sync = () => document.documentElement.style.setProperty("--inset", webFrame.getZoomFactor());
        window.addEventListener("DOMContentLoaded", sync, { once: true });
        window.addEventListener("resize", sync);`,
        { authBranch: "none" },
      ),
    );
  });

  it("rejects required API names that only appear in strings", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`
          "desktopBridge getClientPlatform getLocalEnvironmentBootstraps pickFolder";
          require("electron");
        `),
      /missing executable APIs/,
    );
  });

  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getClientPlatform: () => process.platform,",
            "getClientPlatform: undefined,",
          ),
        ),
      /missing executable APIs: getClientPlatform/,
    );
  });

  it("accepts a required API exposed through a function alias", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        const readClientPlatform = () => process.platform;
        ${validPreload.replace(
          "getClientPlatform: () => process.platform,",
          "getClientPlatform: readClientPlatform,",
        )}
      `),
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("ignores import-like text in strings", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`${validPreload}\nconst message = 'import /* comment */("module")';`),
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("rejects unsupported optional require calls", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire?.("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("accepts Electron sandbox module aliases", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        ${validPreload}
        require("electron/common");
        require("electron/renderer");
        require("node:events");
        require("node:timers");
        require("node:url");
      `),
    );
  });

  it("ignores require-like text in strings and comments", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        ${validPreload}
        const message = 'require("node:fs")';
        // require("node:path")
      `),
    );
  });
});
