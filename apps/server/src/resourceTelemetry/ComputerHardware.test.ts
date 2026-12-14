import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ComputerHardware from "./ComputerHardware.ts";

const GIB = 1024 ** 3;

interface Call {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** Answers each command from `outputs`; a command not listed is not installed. */
const fakeRunner = (outputs: Readonly<Record<string, string>>, calls: Array<Call>) =>
  Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) => {
      calls.push({ command: input.command, args: input.args });
      const stdout = outputs[input.command];
      return stdout === undefined
        ? Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command: input.command,
              argumentCount: input.args.length,
              cause: PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                description: `${input.command} is not installed`,
              }),
            }),
          )
        : Effect.succeed({
            stdout,
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
    },
  });

const read = (options: {
  readonly platform: NodeJS.Platform;
  readonly outputs: Readonly<Record<string, string>>;
  readonly freeDisk?: (directory: string) => Promise<number>;
  readonly arch?: string;
  readonly reads?: number;
}) =>
  Effect.gen(function* () {
    const calls: Array<Call> = [];
    const hardware = yield* Effect.service(ComputerHardware.ComputerHardware).pipe(
      Effect.provide(
        Layer.effect(
          ComputerHardware.ComputerHardware,
          ComputerHardware.makeWith({
            totalMemory: () => 64 * GIB,
            arch: () => options.arch ?? "arm64",
            freeDisk: options.freeDisk ?? (async () => 200 * GIB),
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              fakeRunner(options.outputs, calls),
              Layer.succeed(HostProcess.Platform, options.platform),
              ServerConfig.ServerConfig.layerTest(process.cwd(), {
                prefix: "computer-hardware-test-",
              }).pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        ),
      ),
    );
    let last = yield* hardware.read;
    for (let index = 1; index < (options.reads ?? 1); index++) last = yield* hardware.read;
    return { hardware: last, calls };
  });

describe("ComputerHardware", () => {
  it.effect("reads an Apple chip's shared memory once per server process", () =>
    Effect.gen(function* () {
      const { hardware, calls } = yield* read({
        platform: "darwin",
        outputs: { "/usr/sbin/sysctl": "Apple M3 Max\n" },
        reads: 3,
      });
      expect(hardware).toEqual({
        totalMemoryBytes: 64 * GIB,
        unifiedMemory: true,
        chip: "Apple M3 Max",
        gpus: [],
        freeDiskBytes: 200 * GIB,
      });
      expect(calls).toEqual([
        { command: "/usr/sbin/sysctl", args: ["-n", "machdep.cpu.brand_string"] },
      ]);
    }),
  );

  it.effect("does not count an Intel Mac's memory as shared with its GPU", () =>
    Effect.gen(function* () {
      const { hardware } = yield* read({
        platform: "darwin",
        outputs: { "/usr/sbin/sysctl": "Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz" },
        arch: "x64",
      });
      expect(hardware.unifiedMemory).toBe(false);
    }),
  );

  it.effect("still counts an arm64 Mac's memory as shared when sysctl doesn't answer", () =>
    Effect.gen(function* () {
      const appleSilicon = yield* read({ platform: "darwin", outputs: {}, arch: "arm64" });
      expect(appleSilicon.hardware).toMatchObject({ unifiedMemory: true, gpus: [] });
      expect(appleSilicon.hardware.chip).toBeUndefined();
      const intel = yield* read({ platform: "darwin", outputs: {}, arch: "x64" });
      expect(intel.hardware.unifiedMemory).toBe(false);
    }),
  );

  it.effect("lists each NVIDIA card's memory on Linux and Windows", () =>
    Effect.gen(function* () {
      for (const platform of ["linux", "win32"] as const) {
        const { hardware, calls } = yield* read({
          platform,
          outputs: {
            "nvidia-smi": "24564 MiB, NVIDIA GeForce RTX 4090\r\n12288 MiB, NVIDIA RTX A2000\r\n",
          },
        });
        expect(hardware.gpus).toEqual([
          { name: "NVIDIA GeForce RTX 4090", memoryBytes: 24_564 * 1024 ** 2 },
          { name: "NVIDIA RTX A2000", memoryBytes: 12_288 * 1024 ** 2 },
        ]);
        expect(calls).toEqual([
          {
            command: "nvidia-smi",
            args: ["--query-gpu=memory.total,name", "--format=csv,noheader"],
          },
        ]);
      }
    }),
  );

  it.effect(
    "reports no cards when nvidia-smi is missing, and no free disk when it can't be read",
    () =>
      Effect.gen(function* () {
        const { hardware } = yield* read({
          platform: "linux",
          outputs: {},
          freeDisk: () => Promise.reject(new Error("ENOENT")),
        });
        expect(hardware).toEqual({ totalMemoryBytes: 64 * GIB, unifiedMemory: false, gpus: [] });
      }),
  );

  it("skips a card whose memory the driver can't report", () => {
    expect(
      ComputerHardware.readNvidiaSmi("[N/A], NVIDIA GH200 480GB\n81559 MiB, NVIDIA H100 80GB HBM3"),
    ).toEqual([{ name: "NVIDIA H100 80GB HBM3", memoryBytes: 81_559 * 1024 ** 2 }]);
  });

  it("parses Apple Silicon Metal GPU core count from ioreg AGXAccelerator output", () => {
    const sampleIoreg = `+-o AGXAcceleratorG17X  <class AGXAcceleratorG17X, id 0x1000005ac, registered, matched, active, busy 0 (8211 ms), retain 117>
      "model" = "Apple M5 Max"
      "gpu-core-count" = 40
      "IOClass" = "AGXAcceleratorG17X"
`;
    expect(ComputerHardware.readAppleMetalGpuCoreCount(sampleIoreg)).toBe(40);
    expect(ComputerHardware.readAppleMetalGpuCoreCount("")).toBeUndefined();
    expect(ComputerHardware.readAppleMetalGpuCoreCount('"gpu-core-count" = 0')).toBeUndefined();
    expect(ComputerHardware.readAppleMetalGpuCoreCount('"model" = "Apple M5 Max"')).toBeUndefined();
  });
});
