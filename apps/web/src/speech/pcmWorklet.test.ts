import { expect, it, vi } from "vite-plus/test";

it("meters microphone-only capture like transcription without emitting PCM", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: { processorOptions: { meterOnly: boolean } }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  await import("./pcmWorklet");
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
  };
  const levels = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});

it("flushes trailing partial PCM samples (<8000) on 'flush' without stopping continuous capture", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions?: { meterOnly?: boolean; continuous?: boolean };
  }) => Worklet;
  setGlobal("sampleRate", 16_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");

  const proc = new Processor({ processorOptions: { continuous: true } });
  proc.port.onmessage?.({ data: "start" });

  // Feed 2,000 samples (~125 ms at 16 kHz) — below the 3,200-sample (200 ms) chunk boundary!
  proc.process([[new Float32Array(2_000).fill(0.2)]]);
  const pcmBeforeFlush = proc.port.postMessage.mock.calls
    .map(([data]) => data)
    .filter((data): data is Float32Array => data instanceof Float32Array);
  expect(pcmBeforeFlush).toHaveLength(0);

  // Send "flush" -> MUST emit the partial 2,000-sample chunk immediately, then "flushed"
  proc.port.onmessage?.({ data: "flush" });
  const callsAfterFlush = proc.port.postMessage.mock.calls.map(([data]) => data);
  const flushedPcm = callsAfterFlush.filter(
    (data): data is Float32Array => data instanceof Float32Array,
  );
  expect(flushedPcm).toHaveLength(1);
  expect(flushedPcm[0]!.length).toBe(2_000);
  expect(callsAfterFlush.at(-1)).toBe("flushed");

  // Continuous recording remains active for the next utterance!
  proc.port.postMessage.mockClear();
  proc.process([[new Float32Array(1_600).fill(0.3)]]);
  proc.port.onmessage?.({ data: "flush" });
  const secondFlushPcm = proc.port.postMessage.mock.calls
    .map(([data]) => data)
    .filter((data): data is Float32Array => data instanceof Float32Array);
  expect(secondFlushPcm).toHaveLength(1);
  expect(secondFlushPcm[0]!.length).toBe(1_600);
  expect(proc.port.postMessage).toHaveBeenLastCalledWith("flushed");
});

it("flushes downsampled 48 kHz FIR tail cleanly on 'flush' for macOS native AudioContext", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions?: { meterOnly?: boolean; continuous?: boolean };
  }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");

  const proc = new Processor({ processorOptions: { continuous: true } });
  proc.port.onmessage?.({ data: "start" });

  // Feed 6,000 samples at 48 kHz (= 125 ms -> ~2,000 downsampled 16 kHz samples, below 3,200 chunk)
  proc.process([[new Float32Array(6_000).fill(0.25)]]);
  const beforeFlush = proc.port.postMessage.mock.calls
    .map(([data]) => data)
    .filter((data): data is Float32Array => data instanceof Float32Array);
  expect(beforeFlush).toHaveLength(0);

  proc.port.onmessage?.({ data: "flush" });
  const afterFlush = proc.port.postMessage.mock.calls.map(([data]) => data);
  const flushedPcm = afterFlush.filter(
    (data): data is Float32Array => data instanceof Float32Array,
  );
  expect(flushedPcm).toHaveLength(1);
  // 48 kHz -> 16 kHz decimation yields ~2,000 samples (+/- FIR filter latency)
  expect(flushedPcm[0]!.length).toBeGreaterThan(1_900);
  expect(flushedPcm[0]!.length).toBeLessThanOrEqual(2_100);
  expect(afterFlush.at(-1)).toBe("flushed");
});

it("drops pre-barge-in buffered samples and clears FIR filter state on 'discard'", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions?: { meterOnly?: boolean; continuous?: boolean };
  }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");

  const proc = new Processor({ processorOptions: { continuous: true } });
  proc.port.onmessage?.({ data: "start" });

  // Buffer 4,800 samples of loud TTS echo (-0.9) at 48 kHz (below 3,200 downsampled chunk)
  proc.process([[new Float32Array(4_800).fill(-0.9)]]);
  // Barge-in triggers "discard" -> clears buffered chunk AND 63-tap FIR history!
  proc.port.onmessage?.({ data: "discard" });
  proc.port.postMessage.mockClear();

  // Feed 3,000 samples of post-barge-in user speech (+0.5) and flush
  proc.process([[new Float32Array(3_000).fill(0.5)]]);
  proc.port.onmessage?.({ data: "flush" });

  const flushedPcm = proc.port.postMessage.mock.calls
    .map(([data]) => data)
    .filter((data): data is Float32Array => data instanceof Float32Array);
  expect(flushedPcm).toHaveLength(1);
  // Zero negative -0.9 echo samples may survive across "discard" (small ~-0.02 Gibbs ripple on step is normal for 63-tap FIR).
  expect(flushedPcm[0]!.length).toBeLessThan(1_100);
  expect(Math.min(...flushedPcm[0]!)).toBeGreaterThan(-0.05);
});
