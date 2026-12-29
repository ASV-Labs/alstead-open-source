#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Host-side Android foldable & phone verification driver.

import { PAIRING_TOKEN_PARAM } from "@alstead/contracts/alsteadContract";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { APP_VARIANT_IDENTITY } from "./lib/mobile-app-identity.ts";
import {
  SHOWCASE_ENVIRONMENTS,
  SHOWCASE_PROJECTS,
  type ShowcaseScene,
  seedShowcaseEnvironment,
} from "./mobile-showcase-environment.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const MOBILE_ROOT = NodePath.join(REPO_ROOT, "apps/mobile");
const ANDROID_PACKAGE = APP_VARIANT_IDENTITY.production.androidPackage;
const APP_SCHEME = APP_VARIANT_IDENTITY.production.schemes[0];
const APK_PATH = NodePath.join(MOBILE_ROOT, "android/app/build/outputs/apk/debug/app-debug.apk");
const DEV_CLIENT_LAUNCH_FLAGS = "disableOnboarding=1&disableFab=1&disableAutoLaunch=1";
const METRO_PORT = 8203;
const ANDROID_SDK_ROOT =
  NodeProcess.env.ANDROID_HOME ??
  NodeProcess.env.ANDROID_SDK_ROOT ??
  NodePath.join(NodeOS.homedir(), "Library/Android/sdk");

export const ANDROID_CORE_SCREENS: ReadonlyArray<ShowcaseScene> = [
  "threads",
  "thread",
  "board",
  "terminal",
  "review",
  "local-compute",
  "preview",
  "voice",
];

export interface AndroidPostureSpec {
  readonly id: string;
  readonly label: string;
  readonly deviceState: 0 | 1 | 2 | null;
  readonly hingeAngle: number | null;
  readonly userRotation: 0 | 1 | 2 | 3;
}

export const FOLDABLE_POSTURES: ReadonlyArray<AndroidPostureSpec> = [
  {
    id: "1-folded",
    label: "Folded Cover Portrait",
    deviceState: 0,
    hingeAngle: 0,
    userRotation: 0,
  },
  {
    id: "2-flat",
    label: "Unfolded Flat Portrait",
    deviceState: 2,
    hingeAngle: 180,
    userRotation: 0,
  },
  { id: "3-book", label: "Half-Open Book", deviceState: 1, hingeAngle: 90, userRotation: 0 },
  {
    id: "4-tabletop",
    label: "Half-Open Tabletop",
    deviceState: 1,
    hingeAngle: 90,
    userRotation: 1,
  },
];

export const PHONE_POSTURES: ReadonlyArray<AndroidPostureSpec> = [
  {
    id: "1-portrait",
    label: "Baseline Phone Portrait",
    deviceState: null,
    hingeAngle: null,
    userRotation: 0,
  },
];

export const TARGET_AVDS: ReadonlyArray<{
  readonly avd: string;
  readonly foldable: boolean;
}> = [
  { avd: "Alstead_Pixel_9_Pro_Fold", foldable: true },
  { avd: "Alstead_ZFold_7_6_API36", foldable: true },
  { avd: "Pixel_10_Pro", foldable: false },
];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sdkTool(rel: string): string {
  return NodePath.join(ANDROID_SDK_ROOT, rel);
}

async function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? NodeProcess.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (d) => {
      out += String(d);
    });
    child.stderr?.on("data", (d) => {
      err += String(d);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}: ${err || out}`));
    });
  });
}

async function adb(serial: string, args: ReadonlyArray<string>): Promise<string> {
  return await runCommand(sdkTool("platform-tools/adb"), ["-s", serial, ...args]);
}

async function activeDisplayId(serial: string): Promise<string | null> {
  const dump = await adb(serial, ["shell", "dumpsys", "display"]).catch(() => "");
  for (const line of dump.split("\n")) {
    if (!line.includes("DisplayDeviceInfo{") || !line.includes("state ON")) continue;
    const match = /uniqueId="local:(\d+)"/u.exec(line);
    if (match?.[1]) return match[1];
  }
  const sf = await adb(serial, ["shell", "dumpsys", "SurfaceFlinger", "--display-id"]).catch(
    () => "",
  );
  const firstMatch = /^Display (\d+) /mu.exec(sf);
  return firstMatch?.[1] ?? null;
}

async function adbCapturePng(
  serial: string,
  dest: string,
): Promise<{ width: number; height: number }> {
  const displayId = await activeDisplayId(serial);
  const scArgs = displayId
    ? ["-s", serial, "exec-out", "screencap", "-p", "-d", displayId]
    : ["-s", serial, "exec-out", "screencap", "-p"];
  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    NodeChildProcess.execFile(
      sdkTool("platform-tools/adb"),
      scArgs,
      { cwd: REPO_ROOT, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const magicIdx = rawBuf.indexOf(pngMagic);
  const buf = magicIdx > 0 ? rawBuf.subarray(magicIdx) : rawBuf;
  await NodeFSP.writeFile(dest, buf);
  if (buf.length >= 24 && buf.subarray(0, 8).equals(pngMagic)) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

async function stopProcess(child: NodeChildProcess.ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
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

function startShowcaseServer(
  baseDir: string,
  port: number,
  workspaceRoot: string,
  shellPath: string,
  labelProbeDir: string,
) {
  const child = NodeChildProcess.spawn(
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
      cwd: REPO_ROOT,
      env: {
        ...NodeProcess.env,
        PATH: `${labelProbeDir}:${NodeProcess.env.PATH ?? ""}`,
        SHELL: shellPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.resume();
  child.stderr?.on("data", (d) => NodeProcess.stderr.write(d));
  return child;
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
  timeoutMs = 30_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await NodeFSP.readFile(filePath, "utf8").catch(() => "");
    if (text.trim().length > 0) return text.trim();
    await delay(250);
  }
  throw new Error(`${label} (${filePath}) remained empty after ${timeoutMs}ms`);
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
  const out = await runCommand(
    "node",
    ["apps/server/src/bin.ts", "auth", "pairing", "create", "--base-dir", baseDir, "--json"],
    { cwd: REPO_ROOT, env: { ...NodeProcess.env, NO_COLOR: "1" } },
  );
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  const parsed = JSON.parse(out.slice(start, end + 1)) as { readonly credential?: string };
  if (!parsed.credential) throw new Error("Missing pairing credential");
  return parsed.credential;
}

async function waitForV2ThreadsReconciled(baseDir: string, timeoutMs = 30_000): Promise<void> {
  const dbPath = NodePath.join(baseDir, "userdata/statev2.sqlite");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads")
        .get() as { readonly count?: number } | undefined;
      db.close();
      if ((row?.count ?? 0) >= 3) return;
    } catch {
      // retry
    }
    await delay(250);
  }
  throw new Error(`V2 projection threads were not reconciled in ${dbPath} within ${timeoutMs}ms`);
}

async function startMetro(
  port: number,
  env: NodeJS.ProcessEnv,
): Promise<NodeChildProcess.ChildProcess> {
  const metro = NodeChildProcess.spawn(
    "pnpm",
    ["exec", "expo", "start", "--dev-client", "--port", String(port)],
    {
      cwd: MOBILE_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Metro startup timed out")), 90_000);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text.includes("Waiting on http://") || text.includes(`:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    metro.stdout?.on("data", onData);
    metro.stderr?.on("data", (c) => NodeProcess.stderr.write(c));
    metro.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Metro exited unexpectedly with ${code}`));
    });
  });
  return metro;
}

async function runningAndroidAvds(): Promise<Map<string, string>> {
  const out = await runCommand(sdkTool("platform-tools/adb"), ["devices"]);
  const serials = out
    .split("\n")
    .map((l) => l.trim().split(/\s+/u))
    .filter((p) => p[0]?.startsWith("emulator-") && p[1] === "device")
    .map((p) => p[0]!);
  const map = new Map<string, string>();
  for (const serial of serials) {
    const name = (await adb(serial, ["emu", "avd", "name"]).catch(() => "")).split("\n")[0]?.trim();
    if (name) map.set(name, serial);
  }
  return map;
}

async function bootAvd(avd: string): Promise<{ serial: string; started: boolean }> {
  const existing = (await runningAndroidAvds()).get(avd);
  if (existing) {
    await adb(existing, ["wait-for-device"]);
    return { serial: existing, started: false };
  }
  const emu = NodeChildProcess.spawn(
    sdkTool("emulator/emulator"),
    ["-avd", avd, "-no-window", "-no-snapshot-load", "-no-boot-anim"],
    { cwd: REPO_ROOT, stdio: "ignore", detached: true },
  );
  emu.unref();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const serial = (await runningAndroidAvds()).get(avd);
    if (serial) {
      await adb(serial, ["wait-for-device"]);
      const booted = (
        await adb(serial, ["shell", "getprop", "sys.boot_completed"]).catch(() => "")
      ).trim();
      if (booted === "1") {
        await delay(2_000);
        return { serial, started: true };
      }
    }
    await delay(1_500);
  }
  throw new Error(`AVD '${avd}' did not finish booting within 180s`);
}

async function shutdownEmulator(serial: string): Promise<void> {
  await adb(serial, ["emu", "kill"]).catch(() => undefined);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const stillUp = [...(await runningAndroidAvds()).values()].includes(serial);
    if (!stillUp) return;
    await delay(500);
  }
}

async function normalizeEmulator(serial: string): Promise<void> {
  await adb(serial, ["shell", "settings", "put", "global", "window_animation_scale", "0"]);
  await adb(serial, ["shell", "settings", "put", "global", "transition_animation_scale", "0"]);
  await adb(serial, ["shell", "settings", "put", "global", "animator_duration_scale", "0"]);
  await adb(serial, ["shell", "cmd", "uimode", "night", "yes"]);
  await adb(serial, ["shell", "settings", "put", "system", "time_12_24", "12"]);
  await adb(serial, ["shell", "settings", "put", "global", "sysui_demo_allowed", "1"]);
  await adb(serial, [
    "shell",
    "am",
    "broadcast",
    "-a",
    "com.android.systemui.demo",
    "-e",
    "command",
    "enter",
  ]);
  await adb(serial, [
    "shell",
    "am",
    "broadcast",
    "-a",
    "com.android.systemui.demo",
    "-e",
    "command",
    "clock",
    "-e",
    "hhmm",
    "0941",
  ]);
  await adb(serial, [
    "shell",
    "am",
    "broadcast",
    "-a",
    "com.android.systemui.demo",
    "-e",
    "command",
    "battery",
    "-e",
    "level",
    "100",
    "-e",
    "plugged",
    "false",
  ]);
}

async function applyAndroidPosture(serial: string, posture: AndroidPostureSpec): Promise<void> {
  if (posture.deviceState !== null) {
    await adb(serial, ["shell", "cmd", "device_state", "state", String(posture.deviceState)]).catch(
      () => undefined,
    );
    await delay(800);
  }
  if (posture.hingeAngle !== null) {
    await adb(serial, ["emu", "sensor", "set", "hinge-angle0", String(posture.hingeAngle)]).catch(
      () => undefined,
    );
    await delay(1_000);
  }
  await adb(serial, ["shell", "settings", "put", "system", "accelerometer_rotation", "0"]);
  await adb(serial, [
    "shell",
    "settings",
    "put",
    "system",
    "user_rotation",
    String(posture.userRotation),
  ]);
  await adb(serial, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"]).catch(() => undefined);
  await adb(serial, ["shell", "wm", "dismiss-keyguard"]).catch(() => undefined);
  await delay(1_500);
}

async function prepareApp(serial: string, apkPath: string | null): Promise<void> {
  if (apkPath) {
    await adb(serial, ["install", "-r", apkPath]);
  }
  await adb(serial, ["shell", "pm", "clear", ANDROID_PACKAGE]);
  await adb(serial, [
    "shell",
    "pm",
    "grant",
    ANDROID_PACKAGE,
    "android.permission.POST_NOTIFICATIONS",
  ]);
  const prefs = `<?xml version="1.0" encoding="utf-8" standalone="yes" ?>
<map>
  <boolean name="motionGestureEnabled" value="false" />
  <boolean name="touchGestureEnabled" value="false" />
  <boolean name="keyCommandsEnabled" value="false" />
</map>`;
  const b64 = Buffer.from(prefs).toString("base64");
  await adb(serial, [
    "shell",
    `run-as ${ANDROID_PACKAGE} sh -c 'mkdir -p shared_prefs && printf %s ${b64} | base64 -d > shared_prefs/expo.modules.devmenu.sharedpreferences.xml'`,
  ]);
}

async function writeAndroidScene(serial: string, scene: ShowcaseScene): Promise<void> {
  await adb(serial, [
    "shell",
    `run-as ${ANDROID_PACKAGE} sh -c 'mkdir -p files && rm -f files/t3-showcase-ready && printf %s ${scene} > files/t3-showcase-scene'`,
  ]);
}

async function waitForAndroidScene(
  serial: string,
  scene: ShowcaseScene,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await adb(serial, [
      "shell",
      "run-as",
      ANDROID_PACKAGE,
      "cat",
      "files/t3-showcase-ready",
    ]).catch(() => "");
    if (ready.trim() === scene) return;
    await delay(500);
  }
  const diag = await adb(serial, ["logcat", "-d", "-t", "60"]).catch(() => "");
  NodeProcess.stderr.write(`--- logcat tail before timeout ---\n${diag}\n`);
  throw new Error(`Android scene '${scene}' did not report ready within ${timeoutMs}ms`);
}

function encodeAndroidPairingUrls(urls: ReadonlyArray<string>): string {
  return JSON.stringify(urls).replaceAll('"', '\\"');
}

function parseArgs(argv: ReadonlyArray<string>) {
  let outDir = "/tmp/android-fold-verify";
  let skipBuild = false;
  const avds = new Set<string>();
  const scenes = new Set<ShowcaseScene>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out") outDir = argv[++i]!;
    else if (arg === "--skip-build") skipBuild = true;
    else if (arg === "--avds") {
      for (const a of argv[++i]!.split(",")) avds.add(a.trim());
    } else if (arg === "--scenes") {
      for (const s of argv[++i]!.split(",")) scenes.add(s.trim() as ShowcaseScene);
    }
  }
  return { outDir: NodePath.resolve(REPO_ROOT, outDir), skipBuild, avds, scenes };
}

async function main(): Promise<void> {
  const options = parseArgs(NodeProcess.argv.slice(2));
  await NodeFSP.mkdir(options.outDir, { recursive: true });
  const buildEnv: NodeJS.ProcessEnv = {
    ...NodeProcess.env,
    ANDROID_HOME: ANDROID_SDK_ROOT,
    APP_VARIANT: "production",
    ALSTEAD_MOBILE_ALLOW_NO_CLOUD: "1",
    T3_SHOWCASE_CAPTURE_BUILD: "1",
    EXPO_PUBLIC_SHOWCASE: "1",
    EXPO_NO_GIT_STATUS: "1",
  };

  if (!options.skipBuild) {
    await runCommand("pnpm", ["exec", "expo", "prebuild", "--clean", "--platform", "android"], {
      cwd: MOBILE_ROOT,
      env: buildEnv,
    });
    await runCommand(
      "./android/gradlew",
      ["-p", "android", "app:assembleDebug", "-PreactNativeArchitectures=arm64-v8a"],
      {
        cwd: MOBILE_ROOT,
        env: buildEnv,
      },
    );
  }

  const rootTmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-android-fold-"));
  const servers: NodeChildProcess.ChildProcess[] = [];
  let metro: NodeChildProcess.ChildProcess | null = null;
  let activeSerialToShutdown: string | null = null;

  try {
    const serverConfigs: Array<{ readonly baseDir: string; readonly port: number }> = [];
    for (const env of SHOWCASE_ENVIRONMENTS) {
      const project = SHOWCASE_PROJECTS.find((p) => p.id === env.projectIds[0])!;
      const baseDir = NodePath.join(rootTmp, "environments", env.id);
      const workspaceRoot = NodePath.join(baseDir, "workspace", project.directory);
      await NodeFSP.mkdir(workspaceRoot, { recursive: true });
      const shellPath = await createShowcaseShell(baseDir);
      const labelProbeDir = await createShowcaseLabelProbe(baseDir, env.label);
      const port = await reserveAvailablePort();
      const s1 = startShowcaseServer(baseDir, port, workspaceRoot, shellPath, labelProbeDir);
      servers.push(s1);
      await waitForPort(port, `${env.label} initial server`);
      await seedShowcaseEnvironment({ baseDir, projectIds: env.projectIds });
      await waitForFileContent(
        NodePath.join(baseDir, "userdata/environment-id"),
        `${env.label} environment-id`,
      );
      await stopProcess(s1);
      const s2 = startShowcaseServer(baseDir, port, workspaceRoot, shellPath, labelProbeDir);
      servers.push(s2);
      await waitForPort(port, `${env.label} server`);
      await waitForV2ThreadsReconciled(baseDir);
      serverConfigs.push({ baseDir, port });
    }
    const issueAllPairingUrls = async () =>
      await Promise.all(
        serverConfigs.map(async ({ baseDir, port }) =>
          buildPairingUrl(port, await issuePairingCredential(baseDir)),
        ),
      );

    metro = await startMetro(METRO_PORT, buildEnv);
    await waitForPort(METRO_PORT, "Metro");
    await runCommand("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--output",
      "/dev/null",
      `http://127.0.0.1:${METRO_PORT}/apps/mobile/index.bundle?platform=android&dev=true&minify=false`,
    ]);
    const targets =
      options.avds.size > 0 ? TARGET_AVDS.filter((t) => options.avds.has(t.avd)) : TARGET_AVDS;
    const selectedScenes =
      options.scenes.size > 0
        ? ANDROID_CORE_SCREENS.filter((s) => options.scenes.has(s))
        : ANDROID_CORE_SCREENS;

    const telemetry: Array<Record<string, unknown>> = [];

    for (const target of targets) {
      const pairingUrls = await issueAllPairingUrls();
      const { serial, started } = await bootAvd(target.avd);
      if (started) activeSerialToShutdown = serial;
      try {
        await normalizeEmulator(serial);
        await prepareApp(serial, APK_PATH);
        await adb(serial, ["reverse", `tcp:${METRO_PORT}`, `tcp:${METRO_PORT}`]);
        for (const p of pairingUrls) {
          const parsedUrl = new URL(p);
          if (parsedUrl.port) {
            await adb(serial, ["reverse", `tcp:${parsedUrl.port}`, `tcp:${parsedUrl.port}`]);
          }
        }

        const postures = target.foldable ? FOLDABLE_POSTURES : PHONE_POSTURES;
        await applyAndroidPosture(serial, postures[0]!);
        const firstScene = selectedScenes[0] ?? "threads";
        await writeAndroidScene(serial, firstScene);

        const metroUrl = encodeURIComponent(`http://127.0.0.1:${METRO_PORT}?disableOnboarding=1`);
        await adb(serial, [
          "shell",
          "am",
          "start",
          "-W",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          `'${APP_SCHEME}://expo-development-client/?url=${metroUrl}&${DEV_CLIENT_LAUNCH_FLAGS}'`,
          "--es",
          "showcasePairingUrl",
          encodeAndroidPairingUrls(pairingUrls),
          "--es",
          "showcaseScene",
          firstScene,
          "--es",
          "showcaseTheme",
          "workshop-classic",
          ANDROID_PACKAGE,
        ]);

        for (const [postureIdx, posture] of postures.entries()) {
          if (postureIdx > 0) {
            await applyAndroidPosture(serial, posture);
          }
          const wmSize = (await adb(serial, ["shell", "wm", "size"]).catch(() => "")).trim();
          const wmDensity = (await adb(serial, ["shell", "wm", "density"]).catch(() => "")).trim();
          const displaySummary = (
            await adb(serial, ["shell", "dumpsys", "window", "displays"]).catch(() => "")
          )
            .split("\n")
            .filter((l) => /mCurrentRotation|cur=|app=|DisplayFrames/u.test(l))
            .slice(0, 6)
            .join(" | ");

          for (const [sceneIdx, scene] of selectedScenes.entries()) {
            if (!(postureIdx === 0 && sceneIdx === 0)) {
              await writeAndroidScene(serial, scene);
            }
            await waitForAndroidScene(serial, scene);
            await delay(scene === "review" ? 5_000 : 2_500);
            const dest = NodePath.join(options.outDir, target.avd, posture.id, `${scene}.png`);
            await NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true });
            const dims = await adbCapturePng(serial, dest);
            telemetry.push({
              avd: target.avd,
              serial,
              posture: posture.id,
              hingeAngle: posture.hingeAngle,
              userRotation: posture.userRotation,
              scene,
              pngWidth: dims.width,
              pngHeight: dims.height,
              wmSize,
              wmDensity,
              displaySummary,
            });
            NodeProcess.stdout.write(
              `Captured ${target.avd}/${posture.id}/${scene}.png (${dims.width}x${dims.height})\n`,
            );
          }
        }
      } finally {
        if (started) {
          await shutdownEmulator(serial);
          activeSerialToShutdown = null;
        }
      }
    }

    await NodeFSP.writeFile(
      NodePath.join(options.outDir, "android-telemetry.json"),
      JSON.stringify({ telemetry }, null, 2),
    );
  } finally {
    if (activeSerialToShutdown) await shutdownEmulator(activeSerialToShutdown);
    if (metro) await stopProcess(metro);
    for (const s of servers) await stopProcess(s);
    await NodeFSP.rm(rootTmp, { recursive: true, force: true });
  }
}

void main().catch((err: unknown) => {
  NodeProcess.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  NodeProcess.exit(1);
});
