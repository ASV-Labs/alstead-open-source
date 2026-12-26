#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Host-side iPhone Duo 5-posture × 8-screen verification driver.

import { PAIRING_TOKEN_PARAM } from "@alstead/contracts/alsteadContract";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { PNG } from "pngjs";

import { APP_VARIANT_IDENTITY, expoIosProjectName } from "./lib/mobile-app-identity.ts";
import {
  SHOWCASE_ENVIRONMENTS,
  SHOWCASE_PROJECTS,
  type ShowcaseScene,
  seedShowcaseEnvironment,
} from "./mobile-showcase-environment.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const MOBILE_ROOT = NodePath.join(REPO_ROOT, "apps/mobile");
const UITEST_ROOT = NodePath.join(REPO_ROOT, "scripts/mobile-showcase-duo-uitest");
const UITEST_DERIVED_DATA = NodePath.join(MOBILE_ROOT, ".showcase/duo-uitest-derived-data");
const IOS_DERIVED_DATA = NodePath.join(MOBILE_ROOT, ".showcase/ios-derived-data");

const SHOWCASE_IDENTITY = APP_VARIANT_IDENTITY.production;
const BUNDLE_ID = SHOWCASE_IDENTITY.iosBundleIdentifier;
const IOS_PROJECT_NAME = expoIosProjectName(SHOWCASE_IDENTITY.appName);
const IOS_APP_PATH = NodePath.join(
  IOS_DERIVED_DATA,
  `Build/Products/Debug-iphonesimulator/${IOS_PROJECT_NAME}.app`,
);
const DEV_CLIENT_LAUNCH_FLAGS = "disableOnboarding=1&disableFab=1&disableAutoLaunch=1";

export const DUO_CORE_SCREENS: ReadonlyArray<ShowcaseScene> = [
  "threads",
  "thread",
  "board",
  "terminal",
  "review",
  "local-compute",
  "preview",
  "voice",
];

export interface DuoPostureSpec {
  readonly id: string;
  readonly label: string;
  readonly angle: number;
  readonly orientation: "portrait" | "landscapeLeft";
  readonly display: "primary" | "primary-1";
}

export const DUO_POSTURES: ReadonlyArray<DuoPostureSpec> = [
  {
    id: "1-folded-cover-portrait",
    label: "Folded Cover Portrait",
    angle: 0,
    orientation: "portrait",
    display: "primary",
  },
  {
    id: "2-unfolded-flat-portrait",
    label: "Unfolded Flat Portrait",
    angle: Math.PI,
    orientation: "portrait",
    display: "primary-1",
  },
  {
    id: "3-unfolded-flat-landscape",
    label: "Unfolded Flat Landscape",
    angle: Math.PI,
    orientation: "landscapeLeft",
    display: "primary-1",
  },
  {
    id: "4-half-open-book",
    label: "Half-Open Book",
    angle: Math.PI / 2,
    orientation: "portrait",
    display: "primary-1",
  },
  {
    id: "5-half-open-tabletop",
    label: "Half-Open Tabletop",
    angle: Math.PI / 2,
    orientation: "landscapeLeft",
    display: "primary-1",
  },
];

interface CliOptions {
  readonly udid: string | null;
  readonly outDir: string;
  readonly metroPort: number;
  readonly skipBuild: boolean;
  readonly skipMetro: boolean;
  readonly postures: ReadonlySet<string>;
  readonly scenes: ReadonlySet<ShowcaseScene>;
}

function parseArgs(args: ReadonlyArray<string>): CliOptions {
  let udid: string | null = null;
  let outDir = NodePath.join(REPO_ROOT, "artifacts/pod5-duo-audit");
  let metroPort = 8201;
  let skipBuild = false;
  let skipMetro = false;
  const postures = new Set<string>();
  const scenes = new Set<ShowcaseScene>();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--udid") {
      udid = args[++i] ?? null;
    } else if (arg === "--out") {
      outDir = NodePath.resolve(args[++i] ?? outDir);
    } else if (arg === "--metro-port") {
      metroPort = Number(args[++i] ?? metroPort);
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--skip-metro") {
      skipMetro = true;
    } else if (arg === "--postures") {
      for (const item of (args[++i] ?? "").split(",").filter(Boolean)) postures.add(item);
    } else if (arg === "--scenes") {
      for (const item of (args[++i] ?? "").split(",").filter(Boolean)) {
        scenes.add(item as ShowcaseScene);
      }
    }
  }
  return { udid, outDir, metroPort, skipBuild, skipMetro, postures, scenes };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnProcess(
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions = {},
): NodeChildProcess.ChildProcess {
  return NodeChildProcess.spawn(command, args, {
    cwd: REPO_ROOT,
    env: NodeProcess.env,
    stdio: "inherit",
    ...options,
  });
}

async function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions = {},
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(command, args, options);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else {
        reject(
          new Error(`${command} ${args.join(" ")} failed (${signal ?? `exit ${String(code)}`})`),
        );
      }
    });
  });
}

async function commandOutput(
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.ExecFileOptions = {},
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, ...options },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      },
    );
  });
}

async function stopProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, delay(1_000)]);
  }
}

async function reserveAvailablePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not reserve port"));
        return;
      }
      server.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

async function waitForPort(port: number, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.setTimeout(500, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (open) return;
    await delay(500);
  }
  throw new Error(`${label} did not listen on ${port} within ${timeoutMs}ms`);
}

async function waitForFileContent(
  filePath: string,
  label: string,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const content = await NodeFSP.readFile(filePath, "utf8").then(
      (v) => v.trim(),
      () => "",
    );
    if (content) return content;
    await delay(250);
  }
  throw new Error(`${label} missing at ${filePath}`);
}

function selectLanIpv4Address(): string {
  const match = Object.values(NodeOS.networkInterfaces())
    .flatMap((items) => items ?? [])
    .find(
      ({ address, family, internal }) =>
        family === "IPv4" && !internal && !address.startsWith("169.254."),
    )?.address;
  return match ?? "127.0.0.1";
}

async function resolveDuoUdid(explicit: string | null): Promise<string> {
  if (explicit) return explicit;
  const parsed = JSON.parse(
    await commandOutput("xcrun", ["simctl", "list", "devices", "available", "-j"]),
  ) as {
    readonly devices: Readonly<
      Record<string, ReadonlyArray<{ name: string; udid: string; isAvailable: boolean }>>
    >;
  };
  for (const [runtime, devices] of Object.entries(parsed.devices)) {
    if (!runtime.includes("iOS-27-3")) continue;
    const duo = devices.find((d) => d.isAvailable && d.name === "iPhone Duo");
    if (duo) return duo.udid;
  }
  throw new Error("No available iPhone Duo on iOS 27.3 found.");
}

async function createShowcaseShell(baseDir: string): Promise<string> {
  const shellPath = NodePath.join(baseDir, "showcase-shell");
  await NodeFSP.writeFile(
    shellPath,
    `#!/bin/sh\nif [ "$1" = "-ilc" ] || [ "$1" = "-lic" ]; then\n  exec /bin/sh -c "$2"\nfi\nexec /bin/cat\n`,
    { mode: 0o755 },
  );
  return shellPath;
}

async function createShowcaseLabelProbe(baseDir: string, label: string): Promise<string> {
  const binDir = NodePath.join(baseDir, "showcase-bin");
  await NodeFSP.mkdir(binDir, { recursive: true });
  const script = `#!/bin/sh
if [ "$1" = "--get" ] && [ "$2" = "ComputerName" ]; then
  printf '%s\\n' ${JSON.stringify(label)}
  exit 0
fi
if [ "$1" = "--pretty" ]; then
  printf '%s\\n' ${JSON.stringify(label)}
  exit 0
fi
exit 1
`;
  await Promise.all(
    ["scutil", "hostnamectl"].map((name) =>
      NodeFSP.writeFile(NodePath.join(binDir, name), script, { mode: 0o755 }),
    ),
  );
  return binDir;
}

function buildPairingUrl(port: number, credential: string): string {
  const url = new URL(`http://127.0.0.1:${port}/`);
  url.hash = new URLSearchParams([[PAIRING_TOKEN_PARAM, credential]]).toString();
  return url.toString();
}

async function issuePairingCredential(baseDir: string): Promise<string> {
  const output = await commandOutput(
    "node",
    ["apps/server/src/bin.ts", "auth", "pairing", "create", "--base-dir", baseDir, "--json"],
    { env: { ...NodeProcess.env, NO_COLOR: "1" } },
  );
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  const parsed = JSON.parse(output.slice(start, end + 1)) as { credential?: string };
  if (!parsed.credential) throw new Error("Missing pairing credential");
  return parsed.credential;
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const png = PNG.sync.read(Buffer.from(bytes));
  return { width: png.width, height: png.height };
}

async function waitForIosScene(
  udid: string,
  scene: ShowcaseScene,
  timeoutMs = 90_000,
): Promise<void> {
  const container = (
    await commandOutput("xcrun", ["simctl", "get_app_container", udid, BUNDLE_ID, "data"])
  ).trim();
  const readyPath = NodePath.join(container, "Library/Caches/T3ShowcaseReadyScene");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const content = await NodeFSP.readFile(readyPath, "utf8").catch(() => "");
    if (content.trim() === scene) return;
    await delay(250);
  }
  throw new Error(`Scene '${scene}' did not report ready within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  const options = parseArgs(NodeProcess.argv.slice(2));
  const udid = await resolveDuoUdid(options.udid);
  const postures =
    options.postures.size > 0
      ? DUO_POSTURES.filter((p) => options.postures.has(p.id))
      : DUO_POSTURES;
  const scenes =
    options.scenes.size > 0
      ? DUO_CORE_SCREENS.filter((s) => options.scenes.has(s))
      : DUO_CORE_SCREENS;

  await NodeFSP.mkdir(options.outDir, { recursive: true });
  const buildEnv = {
    ...NodeProcess.env,
    APP_VARIANT: "production",
    ALSTEAD_MOBILE_ALLOW_NO_CLOUD: "1",
    EXPO_PUBLIC_SHOWCASE: "1",
    EXPO_NO_GIT_STATUS: "1",
  };

  if (!options.skipBuild) {
    await runCommand("pnpm", ["exec", "expo", "prebuild", "--clean", "--platform", "ios"], {
      cwd: MOBILE_ROOT,
      env: buildEnv,
    });
    await runCommand(
      "xcodebuild",
      [
        "-workspace",
        NodePath.join(MOBILE_ROOT, `ios/${IOS_PROJECT_NAME}.xcworkspace`),
        "-scheme",
        IOS_PROJECT_NAME,
        "-configuration",
        "Debug",
        "-sdk",
        "iphonesimulator",
        "-destination",
        `id=${udid}`,
        "-derivedDataPath",
        IOS_DERIVED_DATA,
        "-quiet",
        "ARCHS=arm64",
        "ONLY_ACTIVE_ARCH=YES",
        "build",
      ],
      { cwd: MOBILE_ROOT, env: buildEnv },
    );
    await runCommand(
      "xcodebuild",
      [
        "-project",
        NodePath.join(UITEST_ROOT, "DuoPostureHarness.xcodeproj"),
        "-scheme",
        "DuoPostureUITests",
        "-sdk",
        "iphonesimulator",
        "-destination",
        `id=${udid}`,
        "-derivedDataPath",
        UITEST_DERIVED_DATA,
        "-quiet",
        "ARCHS=arm64",
        "ONLY_ACTIVE_ARCH=YES",
        "build-for-testing",
      ],
      { cwd: UITEST_ROOT, env: buildEnv },
    );
  }

  const rootTmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-duo-audit-"));
  const servers: NodeChildProcess.ChildProcess[] = [];
  let metro: NodeChildProcess.ChildProcess | null = null;
  const metroHost = selectLanIpv4Address();

  try {
    const serverConfigs: Array<{ baseDir: string; port: number }> = [];
    for (const env of SHOWCASE_ENVIRONMENTS) {
      const project = SHOWCASE_PROJECTS.find((p) => p.id === env.projectIds[0])!;
      const baseDir = NodePath.join(rootTmp, "environments", env.id);
      const workspaceRoot = NodePath.join(baseDir, "workspace", project.directory);
      const port = await reserveAvailablePort();
      await NodeFSP.mkdir(workspaceRoot, { recursive: true });
      const shellPath = await createShowcaseShell(baseDir);
      const labelProbeDir = await createShowcaseLabelProbe(baseDir, env.label);
      const spawnEnvServer = () =>
        spawnProcess(
          "node",
          [
            "apps/server/src/bin.ts",
            "serve",
            "--host",
            "0.0.0.0",
            "--port",
            String(port),
            "--base-dir",
            baseDir,
            "--no-browser",
            "--log-level",
            "error",
            workspaceRoot,
          ],
          {
            env: {
              ...NodeProcess.env,
              PATH: `${labelProbeDir}:${NodeProcess.env.PATH ?? ""}`,
              SHELL: shellPath,
            },
          },
        );
      const initialServer = spawnEnvServer();
      await waitForPort(port, `${env.label} initial server`);
      await seedShowcaseEnvironment({ baseDir, projectIds: env.projectIds });
      await waitForFileContent(
        NodePath.join(baseDir, "userdata/environment-id"),
        `${env.label} environment-id`,
      );
      // Restart once after seeding V1 tables so LegacyV1ThreadImporter.reconcileShells
      // deterministically hydrates orchestration_v2_projection_threads before mobile connects.
      await stopProcess(initialServer);
      const server = spawnEnvServer();
      servers.push(server);
      await waitForPort(port, `${env.label} server`);
      const dbPath = NodePath.join(baseDir, "userdata/statev2.sqlite");
      const v2Deadline = Date.now() + 30_000;
      while (Date.now() < v2Deadline) {
        let v2Count = 0;
        try {
          const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          const row = db
            .prepare("SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads")
            .get() as { count: number };
          v2Count = row.count;
          db.close();
        } catch {
          v2Count = 0;
        }
        if (v2Count >= 3) break;
        await delay(200);
      }
      serverConfigs.push({ baseDir, port });
    }
    const issueAllPairingUrls = async () =>
      Promise.all(
        serverConfigs.map(async ({ baseDir, port }) =>
          buildPairingUrl(port, await issuePairingCredential(baseDir)),
        ),
      );
    let pairingUrls = await issueAllPairingUrls();

    if (!options.skipMetro) {
      metro = spawnProcess(
        "pnpm",
        ["exec", "expo", "start", "--dev-client", "--port", String(options.metroPort)],
        { cwd: MOBILE_ROOT, env: buildEnv },
      );
      await waitForPort(options.metroPort, "Metro");
      await runCommand("curl", [
        "--fail",
        "--silent",
        "--show-error",
        "--output",
        "/dev/null",
        `http://${metroHost}:${options.metroPort}/apps/mobile/index.bundle?platform=ios&dev=true&minify=false`,
      ]);
    }

    // Boot & normalize iPhone Duo
    const listJson = JSON.parse(
      await commandOutput("xcrun", ["simctl", "list", "devices", "-j"]),
    ) as {
      devices: Record<string, Array<{ udid: string; state: string }>>;
    };
    const state = Object.values(listJson.devices)
      .flat()
      .find((d) => d.udid === udid)?.state;
    if (state !== "Booted") {
      await runCommand("xcrun", ["simctl", "boot", udid]);
      await runCommand("xcrun", ["simctl", "bootstatus", udid, "-b"]);
    }
    await runCommand("xcrun", ["simctl", "ui", udid, "appearance", "dark"]);
    await runCommand("xcrun", [
      "simctl",
      "status_bar",
      udid,
      "override",
      "--time",
      "9:41",
      "--batteryState",
      "charged",
      "--batteryLevel",
      "100",
      "--wifiBars",
      "3",
      "--cellularBars",
      "4",
    ]);
    await runCommand("xcrun", ["simctl", "uninstall", udid, BUNDLE_ID]).catch(() => undefined);
    await runCommand("xcrun", ["simctl", "install", udid, IOS_APP_PATH]);

    // Pre-suppress Expo Dev Menu onboarding / launch overlay inside the simulator app defaults.
    await runCommand("xcrun", [
      "simctl",
      "spawn",
      udid,
      "defaults",
      "write",
      BUNDLE_ID,
      "EXDevMenuIsOnboardingFinished",
      "-bool",
      "YES",
    ]).catch(() => undefined);
    await runCommand("xcrun", [
      "simctl",
      "spawn",
      udid,
      "defaults",
      "write",
      BUNDLE_ID,
      "EXDevMenuShowsAtLaunch",
      "-bool",
      "NO",
    ]).catch(() => undefined);

    const container = (
      await commandOutput("xcrun", ["simctl", "get_app_container", udid, BUNDLE_ID, "data"])
    ).trim();
    const cachesDir = NodePath.join(container, "Library/Caches");
    const scenePath = NodePath.join(cachesDir, "T3ShowcaseScene");
    const readyPath = NodePath.join(cachesDir, "T3ShowcaseReadyScene");
    await NodeFSP.mkdir(cachesDir, { recursive: true });
    await NodeFSP.rm(readyPath, { force: true });
    const firstScene = scenes[0] ?? "threads";
    await NodeFSP.writeFile(scenePath, firstScene);

    const metroUrl = `http://${metroHost}:${options.metroPort}?${DEV_CLIENT_LAUNCH_FLAGS}`;
    const launchShowcaseApp = async (terminateRunningProcess: boolean) => {
      await runCommand("xcrun", [
        "simctl",
        "launch",
        ...(terminateRunningProcess ? ["--terminate-running-process"] : []),
        udid,
        BUNDLE_ID,
        "--initialUrl",
        metroUrl,
        "--showcasePairingUrl",
        JSON.stringify(pairingUrls),
        "--showcaseScene",
        firstScene,
        "--showcaseTheme",
        "workshop-classic",
      ]);
    };

    await launchShowcaseApp(true);

    // Wait for first scene initial load before running XCUITest loop (retry once if dev-client stalls after initial install)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const isLastAttempt = attempt === 1;
      try {
        await waitForIosScene(udid, firstScene, attempt === 0 ? 75_000 : 120_000);
        break;
      } catch (error) {
        if (isLastAttempt) throw error;
        NodeProcess.stderr.write(
          `[duo] first scene "${firstScene}" timed out on attempt 1; relaunching...\n`,
        );
        pairingUrls = await issueAllPairingUrls();
        await NodeFSP.rm(readyPath, { force: true });
        await NodeFSP.writeFile(scenePath, firstScene);
        await launchShowcaseApp(true);
      }
    }

    // Build step queue for XCUITest
    type Step =
      | { op: "activate" }
      | {
          op: "setPosture";
          posture: string;
          angle: number;
          orientation: "portrait" | "landscapeLeft";
          checkFrame?: boolean;
          _postureSpec?: DuoPostureSpec;
        }
      | { op: "prepareScene"; posture: DuoPostureSpec; scene: ShowcaseScene }
      | {
          op: "inspect";
          posture: string;
          scene: string;
          inspectAx: boolean;
          _postureSpec: DuoPostureSpec;
          _scene: ShowcaseScene;
        }
      | { op: "done" };

    const steps: Step[] = [{ op: "activate" }];
    for (const posture of postures) {
      if (scenes.includes("threads")) {
        steps.push({ op: "prepareScene", posture, scene: "threads" });
      }
      steps.push({
        op: "setPosture",
        posture: posture.id,
        angle: posture.angle,
        orientation: posture.orientation,
        checkFrame: scenes.includes("threads"),
        _postureSpec: posture,
      });
      for (const scene of scenes) {
        steps.push({ op: "prepareScene", posture, scene });
        steps.push({
          op: "inspect",
          posture: posture.id,
          scene,
          inspectAx:
            scene === "threads" ||
            (posture.id === "5-half-open-tabletop" && scene === "local-compute"),
          _postureSpec: posture,
          _scene: scene,
        });
      }
    }
    // P3-9: Unfolded flat landscape -> Folded cover fold-back regression check
    if (scenes.includes("threads") && postures[0]) {
      steps.push({ op: "prepareScene", posture: postures[0], scene: "threads" });
    }
    steps.push({
      op: "setPosture",
      posture: "p3-9-unfolded-landscape",
      angle: Math.PI,
      orientation: "landscapeLeft",
      checkFrame: scenes.includes("threads"),
    });
    steps.push({
      op: "setPosture",
      posture: "p3-9-fold-back-cover",
      angle: 0,
      orientation: "portrait",
      checkFrame: scenes.includes("threads"),
    });
    steps.push({ op: "done" });

    let stepIndex = 0;
    let activeScene: ShowcaseScene = scenes[0] ?? "threads";
    const telemetry: Array<Record<string, unknown>> = [];
    let rejectCoord: ((err: unknown) => void) | null = null;
    const coordErrorPromise = new Promise<never>((_resolve, reject) => {
      rejectCoord = reject;
    });

    const coordServer = NodeHttp.createServer((req, res) => {
      void (async () => {
        try {
          if (req.method === "GET" && req.url === "/step") {
            while (stepIndex < steps.length) {
              const current = steps[stepIndex]!;
              stepIndex += 1;
              if (current.op === "prepareScene") {
                if (activeScene !== current.scene) {
                  await NodeFSP.rm(readyPath, { force: true });
                  await NodeFSP.writeFile(scenePath, current.scene);
                  await waitForIosScene(udid, current.scene, 90_000);
                  activeScene = current.scene;
                }
                const settleMs =
                  current.scene === "review" || current.scene === "preview" ? 3_500 : 1_500;
                await delay(settleMs);
                continue;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify(current));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ op: "done" }));
            return;
          }

          if (req.method === "POST" && req.url === "/report") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >;
            telemetry.push(body);
            NodeProcess.stdout.write(`[duo-uitest] ${JSON.stringify(body)}\n`);

            if (body.op === "inspect") {
              const postureId = String(body.posture);
              const scene = String(body.scene);
              const postureSpec = postures.find((p) => p.id === postureId);
              if (postureSpec) {
                const postureDir = NodePath.join(options.outDir, postureId);
                await NodeFSP.mkdir(postureDir, { recursive: true });
                const dest = NodePath.join(postureDir, `${scene}.png`);
                await runCommand("xcrun", [
                  "simctl",
                  "io",
                  udid,
                  "screenshot",
                  `--display=${postureSpec.display}`,
                  dest,
                ]);
                const frameRaw = (body.frame ??
                  telemetry.toReversed().find((t) => t.posture === postureId && t.frame)?.frame) as
                  | { width?: number; height?: number }
                  | undefined;
                const dims = readPngDimensions(await NodeFSP.readFile(dest));
                if (
                  frameRaw &&
                  typeof frameRaw.width === "number" &&
                  typeof frameRaw.height === "number"
                ) {
                  if (frameRaw.height > frameRaw.width && dims.width > dims.height) {
                    await runCommand("sips", ["--rotate", "90", dest]);
                  } else if (frameRaw.width > frameRaw.height && dims.height > dims.width) {
                    await runCommand("sips", ["--rotate", "270", dest]);
                  }
                }
                const finalDims = readPngDimensions(await NodeFSP.readFile(dest));
                NodeProcess.stdout.write(
                  `Captured ${NodePath.relative(REPO_ROOT, dest)} (${finalDims.width}×${finalDims.height}, display=${postureSpec.display})\n`,
                );
              }
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          res.writeHead(404);
          res.end();
        } catch (err) {
          rejectCoord?.(err);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "text/plain" });
          }
          res.end(err instanceof Error ? err.message : String(err));
        }
      })();
    });

    await new Promise<void>((resolve) => coordServer.listen(0, "127.0.0.1", resolve));
    const coordAddress = coordServer.address() as NodeNet.AddressInfo;
    const coordUrl = `http://127.0.0.1:${coordAddress.port}`;

    try {
      const productsDir = NodePath.join(UITEST_DERIVED_DATA, "Build/Products");
      const xctestrunFiles = (await NodeFSP.readdir(productsDir)).filter(
        (f) => f.endsWith(".xctestrun") && !f.startsWith("tmp-"),
      );
      if (xctestrunFiles.length === 0) {
        throw new Error("Could not locate .xctestrun in duo-uitest-derived-data");
      }
      const origXctestrunPath = NodePath.join(productsDir, xctestrunFiles[0]!);
      const patchedXctestrunPath = NodePath.join(
        productsDir,
        `tmp-${Date.now()}-${xctestrunFiles[0]!}`,
      );
      const origPlist = await NodeFSP.readFile(origXctestrunPath, "utf8");
      const envInsertion = `\t\t\t\t\t\t<key>DUO_COORD_URL</key>\n\t\t\t\t\t\t<string>${coordUrl}</string>\n\t\t\t\t\t\t<key>DUO_TARGET_BUNDLE_ID</key>\n\t\t\t\t\t\t<string>${BUNDLE_ID}</string>\n`;
      const patchedPlist = origPlist.replace(
        "<key>EnvironmentVariables</key>\n\t\t\t\t\t<dict>\n",
        `<key>EnvironmentVariables</key>\n\t\t\t\t\t<dict>\n${envInsertion}`,
      );
      if (patchedPlist === origPlist) {
        throw new Error("Failed to inject DUO_COORD_URL into .xctestrun EnvironmentVariables");
      }
      await NodeFSP.writeFile(patchedXctestrunPath, patchedPlist, "utf8");
      try {
        await Promise.race([
          runCommand(
            "xcodebuild",
            [
              "test-without-building",
              "-xctestrun",
              patchedXctestrunPath,
              "-destination",
              `id=${udid}`,
            ],
            { cwd: UITEST_ROOT },
          ),
          coordErrorPromise,
        ]);
      } finally {
        await NodeFSP.rm(patchedXctestrunPath, { force: true });
      }
    } finally {
      coordServer.close();
    }

    await NodeFSP.writeFile(
      NodePath.join(options.outDir, "duo-telemetry.json"),
      JSON.stringify({ udid, metroHost, telemetry }, null, 2),
    );
  } finally {
    if (metro) await stopProcess(metro);
    for (const s of servers) await stopProcess(s);
    await NodeFSP.rm(rootTmp, { recursive: true, force: true });
  }
}

void main().catch((err: unknown) => {
  NodeProcess.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  NodeProcess.exit(1);
});
