import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { parse } from "acorn";

const expectedDesktopBridgeApis = [
  "getClientPlatform",
  "getLocalEnvironmentBootstraps",
  "getPathForFile",
  "pickFolder",
];
const alsteadAuthBridgeGlobal = "alsteadAuthBridge";
const expectedAlsteadAuthBridgeApis = ["getToken", "signIn", "signOut", "cancel"];
const preloadExecutionTimeoutMs = 1_000;
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const electronVersion = desktopPackage.dependencies.electron;

const isSyntaxNode = (value) =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const inspectBundle = (source) => {
  const runtimeImports = [];
  const visit = (node) => {
    if (node.type === "ImportExpression") {
      throw new Error("Desktop preload bundle contains a dynamic import() call");
    }

    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      if (node.callee.name === "require") {
        const [argument] = node.arguments;
        if (node.arguments.length !== 1 || argument?.type !== "Literal") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        if (typeof argument.value !== "string") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        runtimeImports.push(argument.value);
      }
    }

    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isSyntaxNode(item)) visit(item);
        }
      } else if (isSyntaxNode(child)) {
        visit(child);
      }
    }
  };

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  return runtimeImports;
};

const createSandboxModules = (exposedGlobals) => {
  const ipcRenderer = {
    invoke: () => Promise.resolve(undefined),
    on: () => undefined,
    removeListener: () => undefined,
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => exposedGlobals.set(name, api),
    },
    ipcRenderer,
    webUtils: {
      getPathForFile: () => "",
    },
    webFrame: {
      getZoomFactor: () => 1,
    },
  };

  return new Map([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents.default],
    ["node:events", NodeEvents.default],
    ["timers", NodeTimers.default],
    ["node:timers", NodeTimers.default],
    ["url", NodeURL.default],
    ["node:url", NodeURL.default],
  ]);
};

const executeBundle = (source, sandboxModules) => {
  const sandboxProcess = {
    contextIsolated: true,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CI verifier supplies the preload's host platform without loading Effect.
    platform: process.platform,
    versions: { electron: electronVersion },
  };
  const requireSandboxModule = (moduleName) => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(
        `Unsupported sandbox module requested during preload execution: ${moduleName}`,
      );
    }
    return sandboxModules.get(moduleName);
  };

  // The preload touches these when it runs on macOS (window-control inset). Inert stand-ins keep
  // the verifier runnable on a Mac as well as on Linux CI.
  const sandboxWindow = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    localStorage: {},
  };
  const sandboxDocument = { documentElement: { style: { setProperty: () => undefined } } };

  NodeVM.runInNewContext(
    source,
    {
      document: sandboxDocument,
      process: sandboxProcess,
      require: requireSandboxModule,
      window: sandboxWindow,
    },
    {
      filename: "desktop-preload.cjs",
      timeout: preloadExecutionTimeoutMs,
    },
  );
};

/**
 * The preload exposes the Sign in with Alstead bridge (`alsteadAuthBridge`) only when the app is
 * built with T3CODE_ALSTEAD_AUTH_URL; other builds have no cloud auth and expose no auth bridge.
 * The verifier must be told which build it is looking at.
 */
export const resolveAuthBranch = (env) =>
  typeof env.T3CODE_ALSTEAD_AUTH_URL === "string" && env.T3CODE_ALSTEAD_AUTH_URL.trim().length > 0
    ? "alstead"
    : "none";

export const verifyPreloadBundle = (
  source,
  { authBranch = resolveAuthBranch(process.env) } = {},
) => {
  if (authBranch !== "alstead" && authBranch !== "none") {
    throw new Error(`Unknown auth branch "${String(authBranch)}": use "alstead" or "none"`);
  }
  const runtimeImports = inspectBundle(source);
  const exposedGlobals = new Map();
  const sandboxModules = createSandboxModules(exposedGlobals);
  const unsupportedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => !sandboxModules.has(moduleName))
    .toSorted();

  if (unsupportedImports.length > 0) {
    throw new Error(
      `Desktop preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`,
    );
  }

  executeBundle(source, sandboxModules);

  const desktopBridge = exposedGlobals.get("desktopBridge");
  const missingApis = expectedDesktopBridgeApis.filter(
    (api) => typeof desktopBridge?.[api] !== "function",
  );
  if (!exposedGlobals.has("desktopBridge")) missingApis.unshift("desktopBridge exposure");
  if (authBranch === "alstead") {
    const alsteadAuthBridge = exposedGlobals.get(alsteadAuthBridgeGlobal);
    if (!exposedGlobals.has(alsteadAuthBridgeGlobal)) {
      missingApis.push(`${alsteadAuthBridgeGlobal} exposure`);
    } else {
      for (const api of expectedAlsteadAuthBridgeApis) {
        if (typeof alsteadAuthBridge?.[api] !== "function") {
          missingApis.push(`${alsteadAuthBridgeGlobal}.${api}`);
        }
      }
    }
  } else if (exposedGlobals.has(alsteadAuthBridgeGlobal)) {
    throw new Error(
      `Desktop preload bundle exposes ${alsteadAuthBridgeGlobal} but a build without cloud auth was expected: set T3CODE_ALSTEAD_AUTH_URL or pass --auth=alstead`,
    );
  }
  // Anything else on window (a third-party SDK bridge, say) is unreviewed surface for the renderer.
  const allowedGlobals = new Set(["desktopBridge", alsteadAuthBridgeGlobal]);
  const unexpectedGlobals = [...exposedGlobals.keys()]
    .filter((name) => !allowedGlobals.has(name))
    .toSorted();
  if (unexpectedGlobals.length > 0) {
    throw new Error(
      `Desktop preload bundle exposes unexpected globals: ${unexpectedGlobals.join(", ")}`,
    );
  }

  if (missingApis.length > 0) {
    throw new Error(`Desktop preload bundle is missing executable APIs: ${missingApis.join(", ")}`);
  }
};

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const preloadUrl = new URL("../dist-electron/preload.cjs", import.meta.url);
  const source = await NodeFSP.readFile(preloadUrl, "utf8");
  const authFlag = process.argv.find((argument) => argument.startsWith("--auth="));
  const authBranch = authFlag ? authFlag.slice("--auth=".length) : resolveAuthBranch(process.env);
  verifyPreloadBundle(source, { authBranch });
  console.log(`Desktop preload bundle verified (${authBranch} auth).`);
}
