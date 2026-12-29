// @effect-diagnostics nodeBuiltinImport:off - Effect has no free-space query.
/**
 * ComputerHardware — what the computer running this server has for running models, for judging
 * which local models fit: total memory, whether the GPU shares it (Apple silicon), NVIDIA cards'
 * own memory, and free disk on the Workshop home's volume.
 *
 * The chip name comes from `/usr/sbin/sysctl -n machdep.cpu.brand_string` on macOS, and cards from
 * `nvidia-smi` with fixed arguments on Linux and Windows, each through the process runner without
 * a shell and with a short timeout; a missing or failing tool means no answer, never an error.
 * Those answers are read once per server process, as hardware doesn't change while it runs; free
 * disk is read on each request.
 *
 * @module resourceTelemetry/ComputerHardware
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type { ComputerGpu, ComputerHardware as ComputerHardwareSnapshot } from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export class ComputerHardware extends Context.Service<
  ComputerHardware,
  { readonly read: Effect.Effect<ComputerHardwareSnapshot> }
>()("@alstead/server/resourceTelemetry/ComputerHardware") {}

const PROBE_TIMEOUT = "5 seconds";
const PROBE_MAX_OUTPUT_BYTES = 16 * 1024;
const MIB = 1024 ** 2;

export const APPLE_METAL_IOREG_PATH = "/usr/sbin/ioreg";
export const APPLE_METAL_IOREG_ARGS = ["-r", "-d", "1", "-c", "AGXAccelerator"] as const;

/** Parses `"gpu-core-count" = <N>` from `ioreg -r -d 1 -c AGXAccelerator` on Apple Silicon. */
export function readAppleMetalGpuCoreCount(output: string): number | undefined {
  const match = /"gpu-core-count"\s*=\s*(\d+)/.exec(output);
  if (match === null) return undefined;
  const cores = Number(match[1]);
  return Number.isSafeInteger(cores) && cores > 0 ? cores : undefined;
}

/** `nvidia-smi --query-gpu=memory.total,name --format=csv,noheader`: one `24564 MiB, NVIDIA …` per card. */
export function readNvidiaSmi(output: string): ReadonlyArray<ComputerGpu> {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s*MiB\s*,\s*(.*\S)\s*$/.exec(line);
    if (match === null) return [];
    const memoryBytes = Number(match[1]) * MIB;
    return Number.isSafeInteger(memoryBytes) && memoryBytes > 0
      ? [{ name: match[2]!, memoryBytes }]
      : [];
  });
}

/** @public `totalMemory`, `arch` and `freeDisk` are parameters so tests do not read the computer running them. */
export const makeWith = (options: {
  readonly totalMemory: () => number;
  /** The server process's CPU architecture; every arm64 Mac is Apple silicon. */
  readonly arch: () => string;
  readonly freeDisk: (directory: string) => Promise<number>;
}) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const platform = yield* HostProcess.Platform;
    const config = yield* ServerConfig;

    const probe = (command: string, args: ReadonlyArray<string>) =>
      processRunner
        .run({
          command,
          args,
          timeout: PROBE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : "")),
          Effect.orElseSucceed(() => ""),
        );

    const fixed = yield* Effect.cached(
      Effect.gen(function* () {
        const totalMemoryBytes = Math.max(0, Math.floor(options.totalMemory()));
        if (platform === "darwin") {
          // By path: an app launched from the Finder may not have /usr/sbin on its PATH.
          const chip = (yield* probe("/usr/sbin/sysctl", [
            "-n",
            "machdep.cpu.brand_string",
          ])).trim();
          return {
            totalMemoryBytes,
            // Intel Macs name an Intel processor; their GPUs are not read. Without a name, an
            // arm64 server still says it's Apple silicon.
            unifiedMemory: chip === "" ? options.arch() === "arm64" : chip.startsWith("Apple "),
            ...(chip === "" ? {} : { chip }),
            gpus: [],
          };
        }
        const gpus =
          platform === "linux" || platform === "win32"
            ? readNvidiaSmi(
                yield* probe("nvidia-smi", [
                  "--query-gpu=memory.total,name",
                  "--format=csv,noheader",
                ]),
              )
            : [];
        return { totalMemoryBytes, unifiedMemory: false, gpus };
      }),
    );

    const read = Effect.gen(function* () {
      const hardware = yield* fixed;
      const free = yield* Effect.tryPromise(() => options.freeDisk(config.baseDir)).pipe(
        Effect.option,
      );
      return free._tag === "Some" && Number.isSafeInteger(free.value) && free.value >= 0
        ? { ...hardware, freeDiskBytes: free.value }
        : hardware;
    }).pipe(Effect.withSpan("ComputerHardware.read"));

    return ComputerHardware.of({ read });
  });

export const layer = Layer.effect(
  ComputerHardware,
  makeWith({
    totalMemory: NodeOS.totalmem,
    arch: NodeOS.arch,
    freeDisk: async (directory) => {
      const stats = await NodeFSP.statfs(directory, { bigint: true });
      return Number(stats.bavail * stats.bsize);
    },
  }),
);
