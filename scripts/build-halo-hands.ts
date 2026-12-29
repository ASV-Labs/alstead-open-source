// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Node build script for the macOS H.A.L.O. Swift helper.
// Builds the native alstead-halo-hands helper (native/halo-hands/*.swift) into
// native/halo-hands/build/alstead-halo-hands.
// Run with `pnpm build:halo-hands` or `node scripts/build-halo-hands.ts` from the repo root.
// Supports `--out <path>` and `--arch arm64|x86_64`. Exits non-zero on failure.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const nativeDir = NodePath.join(repoRoot, "native", "halo-hands");
const defaultOutputPath = NodePath.join(nativeDir, "build", "alstead-halo-hands");

type Arch = "arm64" | "x86_64";

interface BuildOptions {
  outPath: string;
  arch: Arch;
}

function parseArgs(argv: string[]): BuildOptions {
  let outPath = defaultOutputPath;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node build script invoked outside Effect runtime.
  let arch: Arch = process.arch === "x64" ? "x86_64" : "arm64";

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
      const value = argv[++i];
      if (value !== "arm64" && value !== "x86_64") {
        throw new Error(`--arch must be "arm64" or "x86_64" (got ${JSON.stringify(value)})`);
      }
      arch = value;
    } else if (arg.startsWith("--arch=")) {
      const value = arg.slice("--arch=".length);
      if (value !== "arm64" && value !== "x86_64") {
        throw new Error(`--arch must be "arm64" or "x86_64" (got ${JSON.stringify(value)})`);
      }
      arch = value;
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

function main(): void {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node build script invoked outside Effect runtime.
  const hostPlatform = process.platform;
  if (hostPlatform !== "darwin") {
    throw new Error(`alstead-halo-hands is macOS-only (platform is ${hostPlatform})`);
  }

  const { outPath, arch } = parseArgs(process.argv.slice(2));

  const sources = NodeFS.readdirSync(nativeDir)
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => NodePath.join(nativeDir, name));
  if (sources.length === 0) {
    throw new Error(`no Swift sources found in ${nativeDir}`);
  }

  NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });

  const started = performance.now();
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
