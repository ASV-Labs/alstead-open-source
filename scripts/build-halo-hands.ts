// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Node build script for the H.A.L.O. native helper (macOS Swift + Windows Rust).
// Builds the native alstead-halo-hands helper into native/halo-hands/build/alstead-halo-hands[.exe].
// Run with `pnpm build:halo-hands` or `node scripts/build-halo-hands.ts` from the repo root.
// Supports `--out <path>` and `--arch arm64|x86_64|x64`. Exits non-zero on failure.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const macNativeDir = NodePath.join(repoRoot, "native", "halo-hands");
const winNativeDir = NodePath.join(repoRoot, "native", "halo-hands-win");

type Arch = "arm64" | "x86_64";

interface BuildOptions {
  outPath: string;
  arch: Arch;
}

function defaultOutputPathForPlatform(hostPlatform: NodeJS.Platform): string {
  const binaryName = hostPlatform === "win32" ? "alstead-halo-hands.exe" : "alstead-halo-hands";
  return NodePath.join(macNativeDir, "build", binaryName);
}

function parseArgs(argv: string[], hostPlatform: NodeJS.Platform): BuildOptions {
  let outPath = defaultOutputPathForPlatform(hostPlatform);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node build script invoked outside Effect runtime.
  let arch: Arch = process.arch === "x64" ? "x86_64" : "arm64";

  const parseArch = (value: string | undefined): Arch => {
    if (value === "x64" || value === "x86_64") return "x86_64";
    if (value === "arm64") return "arm64";
    throw new Error(`--arch must be "arm64", "x86_64", or "x64" (got ${JSON.stringify(value)})`);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("--out requires a path argument");
      outPath = NodePath.resolve(value);
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new Error("--out requires a path argument");
      outPath = NodePath.resolve(value);
    } else if (arg === "--arch") {
      arch = parseArch(argv[++i]);
    } else if (arg.startsWith("--arch=")) {
      arch = parseArch(arg.slice("--arch=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return { outPath, arch };
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
    : `${(bytes / 1024).toFixed(0)} KiB`;
}

function buildMacHelper(outPath: string, arch: Arch): void {
  const sources = NodeFS.readdirSync(macNativeDir)
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => NodePath.join(macNativeDir, name));
  if (sources.length === 0) {
    throw new Error(`no Swift sources found in ${macNativeDir}`);
  }

  NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });

  const swiftcArgs = [
    "-O",
    "-swift-version",
    "5",
    "-target",
    `${arch}-apple-macos14.0`,
    "-module-name",
    "AlsteadHaloHands",
    "-o",
    outPath,
    ...sources,
  ];
  console.log(
    `[build-halo-hands] swiftc ${swiftcArgs.slice(0, -sources.length).join(" ")} ${sources.length} sources`,
  );
  NodeChildProcess.execFileSync("swiftc", swiftcArgs, { stdio: "inherit" });
  NodeChildProcess.execFileSync("codesign", ["--force", "--sign", "-", outPath], {
    stdio: "inherit",
  });
}

function buildWindowsHelper(outPath: string, arch: Arch): void {
  const manifestPath = NodePath.join(winNativeDir, "Cargo.toml");
  if (!NodeFS.existsSync(manifestPath)) {
    throw new Error(`Windows HALO helper manifest not found at ${manifestPath}`);
  }

  const rustTarget = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const cargoArgs = ["build", "--release", "--manifest-path", manifestPath, "--target", rustTarget];
  console.log(`[build-halo-hands] cargo ${cargoArgs.join(" ")}`);
  NodeChildProcess.execFileSync("cargo", cargoArgs, { stdio: "inherit" });

  const builtExe = NodePath.join(
    winNativeDir,
    "target",
    rustTarget,
    "release",
    "alstead-halo-hands.exe",
  );
  if (!NodeFS.existsSync(builtExe)) {
    throw new Error(`cargo build succeeded but binary was not found at ${builtExe}`);
  }

  NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
  NodeFS.copyFileSync(builtExe, outPath);
}

function main(): void {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node build script invoked outside Effect runtime.
  const hostPlatform = process.platform;
  if (hostPlatform !== "darwin" && hostPlatform !== "win32") {
    throw new Error(
      `alstead-halo-hands supports macOS and Windows hosts (platform is ${hostPlatform})`,
    );
  }

  const { outPath, arch } = parseArgs(process.argv.slice(2), hostPlatform);
  const started = performance.now();

  if (hostPlatform === "darwin") {
    buildMacHelper(outPath, arch);
  } else {
    buildWindowsHelper(outPath, arch);
  }

  const elapsed = performance.now() - started;
  const size = NodeFS.statSync(outPath).size;
  console.log(`[build-halo-hands] output: ${outPath}`);
  console.log(`[build-halo-hands] size: ${formatBytes(size)} (${size} bytes)`);
  console.log(`[build-halo-hands] build time: ${(elapsed / 1000).toFixed(1)} s`);
}

try {
  main();
} catch (error) {
  console.error(
    `[build-halo-hands] failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
