// @effect-diagnostics nodeBuiltinImport:off - Test checks staged model directory directly on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  encodeFloat32ToPcm16Base64,
  HaloVoiceSynthesizer,
  normalizeKokoroText,
  resolveHaloVoiceWorkerPath,
  splitKokoroChunks,
  tokenizeKokoroPhonemes,
} from "./HaloVoiceSynthesizer.ts";

describe("HaloVoiceSynthesizer helpers", () => {
  it("normalizes HALO (and legacy H.A.L.O.), currency, times, and titles for natural Kokoro speech", () => {
    expect(normalizeKokoroText("HALO is ready at 3:05 for $12.50.")).toBe(
      "Halo is ready at 3 oh 5 for 12 dollars and 50 cents.",
    );
    expect(normalizeKokoroText("H.A.L.O.'s ready. Dr. Smith checked H.A.L.O. status.")).toBe(
      "Halo's ready. Doctor Smith checked Halo status.",
    );
    expect(normalizeKokoroText("HALO's ready.")).toBe("Halo's ready.");
  });

  it("splits long text cleanly into sentence chunks without dropping words", () => {
    const longText =
      "First sentence explains the action clearly. Second sentence reports the result cleanly. Third sentence confirms everything is ready for the next command.";
    const chunks = splitKokoroChunks(longText, 90);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join(" ")).toBe(longText);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(90);
    }
  });

  it("tokenizes phonemes into [0, ...ids, 0] and skips unknown symbols", () => {
    const vocab = { a: 10, b: 20, " ": 3 };
    expect(tokenizeKokoroPhonemes("a?b", vocab)).toEqual([0, 10, 20, 0]);
  });

  it("encodes clamped float32 samples into signed 16-bit LE PCM base64", () => {
    const encoded = encodeFloat32ToPcm16Base64(new Float32Array([0, 1, -1, 2.5, Number.NaN]));
    const buf = Buffer.from(encoded, "base64");
    expect(buf.byteLength).toBe(10);
    expect(buf.readInt16LE(0)).toBe(0);
    expect(buf.readInt16LE(2)).toBe(32767);
    expect(buf.readInt16LE(4)).toBe(-32768);
    expect(buf.readInt16LE(6)).toBe(32767);
    expect(buf.readInt16LE(8)).toBe(0);
  });

  it("degrades gracefully when no bundled voice assets exist", () => {
    const synth = new HaloVoiceSynthesizer({ voiceDirs: ["/nonexistent/halo-voice"] });
    const status = synth.getStatus();
    expect(status.available).toBe(false);
    expect(status.voices).toEqual([]);
    expect(status.reason).toContain("not found");
    synth.dispose();
  });

  it("synthesizes live 24 kHz PCM when the local Kokoro voice bundle is staged", async () => {
    const devVoiceDir = NodePath.resolve(
      import.meta.dirname,
      "../../../../native/halo-voice/build",
    );
    if (!NodeFS.existsSync(NodePath.join(devVoiceDir, "model_quantized.onnx"))) {
      return;
    }
    const synth = new HaloVoiceSynthesizer({ voiceDirs: [devVoiceDir] });
    try {
      const status = await synth.warmup();
      expect(status.available).toBe(true);
      expect(status.voices).toContain("af_heart");

      const result = await synth.synthesize({
        text: "H.A.L.O. is ready.",
        voiceId: "af_heart",
        speed: 1.05,
      });
      expect(result.sampleRate).toBe(24_000);
      expect(result.voiceId).toBe("af_heart");
      expect(result.durationMs).toBeGreaterThan(300);
      const pcm = Buffer.from(result.pcm16Base64, "base64");
      expect(pcm.byteLength).toBeGreaterThan(10_000);
    } finally {
      synth.dispose();
    }
  });

  it("skips queued/prefetched sentences immediately before CPU ONNX inference when cancelAll() is called", async () => {
    let releaseFirstRun!: () => void;
    const firstRunGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });
    let markFirstRunEntered!: () => void;
    const firstRunEntered = new Promise<void>((resolve) => {
      markFirstRunEntered = resolve;
    });

    const phonemizeSpy = vi.fn(async (text: string) => [
      text.replace(/[^a-z ]/gi, "").toLowerCase(),
    ]);
    let runCallCount = 0;
    const sessionRunSpy = vi.fn(async () => {
      runCallCount += 1;
      if (runCallCount === 1) {
        markFirstRunEntered();
        await firstRunGate;
      }
      return { waveform: { data: new Float32Array(240).fill(0.1) } };
    });

    class FakeTensor {
      readonly type: string;
      readonly data: unknown;
      readonly dims: readonly number[];
      constructor(type: string, data: unknown, dims: readonly number[]) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
    }

    const vocab: Record<string, number> = { " ": 1 };
    for (let i = 0; i < 26; i += 1) {
      vocab[String.fromCharCode(97 + i)] = i + 2;
    }

    const synth = new HaloVoiceSynthesizer({
      voiceDirs: [],
      injected: {
        ortModule: {
          InferenceSession: { create: vi.fn() },
          Tensor: FakeTensor,
        },
        phonemizerModule: { phonemize: phonemizeSpy },
        session: { run: sessionRunSpy },
        vocab,
        voiceEmbeddings: { af_heart: new Float32Array(510 * 256) },
      },
    });

    try {
      // Queue sentence 1 (blocks inside ONNX inference) and prefetch sentences 2 & 3
      const p1 = synth.synthesize({ text: "hello world", voiceId: "af_heart" });
      const p2 = synth.synthesize({ text: "second sentence prefetched", voiceId: "af_heart" });
      const p3 = synth.synthesize({ text: "third sentence prefetched", voiceId: "af_heart" });

      // Wait deterministically until sentence 1 enters session.run
      await firstRunEntered;
      expect(sessionRunSpy).toHaveBeenCalledTimes(1);

      // User barges in / cancels speech -> cancelAll advances generation token
      const nextGen = synth.cancelAll();
      expect(nextGen).toBe(1);

      // Release sentence 1
      releaseFirstRun();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

      // All cancelled items return empty PCM and NEVER invoke ONNX for sentences 2 & 3!
      expect(r1.pcm16Base64).toBe("");
      expect(r2.pcm16Base64).toBe("");
      expect(r3.pcm16Base64).toBe("");
      expect(sessionRunSpy).toHaveBeenCalledTimes(1);
      expect(phonemizeSpy).toHaveBeenCalledTimes(1);

      // New speech after cancelAll() synthesizes normally under the new generation
      const r4 = await synth.synthesize({ text: "fresh speech", voiceId: "af_heart" });
      expect(r4.pcm16Base64.length).toBeGreaterThan(0);
      expect(sessionRunSpy).toHaveBeenCalledTimes(2);

      // Pre-aborted AbortSignal skips inference completely without touching session.run
      const ac = new AbortController();
      ac.abort();
      const rAborted = await synth.synthesize(
        { text: "aborted sentence", voiceId: "af_heart" },
        { signal: ac.signal },
      );
      expect(rAborted.pcm16Base64).toBe("");
      expect(sessionRunSpy).toHaveBeenCalledTimes(2);

      // cancelPrior: true advances generation and supersedes earlier generation automatically
      const genBefore = synth.currentGeneration;
      const rPrior = await synth.synthesize(
        { text: "urgent interruption", voiceId: "af_heart" },
        { cancelPrior: true },
      );
      expect(synth.currentGeneration).toBe(genBefore + 1);
      expect(rPrior.pcm16Base64.length).toBeGreaterThan(0);
    } finally {
      synth.dispose();
    }
  });

  it("offloads ONNX synthesis to worker_threads with SharedArrayBuffer atomic cancellation", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "halo-worker-voice-"));
    NodeFS.mkdirSync(NodePath.join(tmpDir, "voices"));
    NodeFS.writeFileSync(NodePath.join(tmpDir, "model_quantized.onnx"), Buffer.from("stub"));
    NodeFS.writeFileSync(
      NodePath.join(tmpDir, "tokenizer.json"),
      JSON.stringify({ model: { vocab: { a: 1 } } }),
    );
    NodeFS.writeFileSync(NodePath.join(tmpDir, "voices", "af_heart.bin"), Buffer.alloc(1024));

    const posted: Array<{ type: string; id?: number; generation?: number; text?: string }> = [];
    let capturedCancelCounter: Int32Array | null = null;
    const messageHandlers: Array<(msg: unknown) => void> = [];
    const emitWorkerMessage = (msg: unknown) => {
      for (const fn of messageHandlers) fn(msg);
    };
    const terminateSpy = vi.fn(async () => 0);

    const synth = new HaloVoiceSynthesizer({
      voiceDirs: [tmpDir],
      useWorker: true,
      workerFactory: (initData) => {
        capturedCancelCounter = new Int32Array(initData.cancelBuffer);
        return {
          postMessage: (msg) => {
            posted.push(msg as { type: string; id?: number; generation?: number; text?: string });
            if (msg.type === "warmup") {
              queueMicrotask(() =>
                emitWorkerMessage({ type: "warmup-result", id: msg.id, ok: true }),
              );
            }
          },
          on: (event, listener) => {
            if (event === "message") {
              messageHandlers.push(listener as (msg: unknown) => void);
            }
          },
          terminate: terminateSpy,
        };
      },
    });

    try {
      const warmed = await synth.warmup();
      expect(warmed.available).toBe(true);
      expect(capturedCancelCounter).not.toBeNull();
      expect(Atomics.load(capturedCancelCounter!, 0)).toBe(0);

      // Dispatch two queued requests to worker
      const p1 = synth.synthesize({ text: "Sentence one", voiceId: "af_heart" });
      const p2 = synth.synthesize({ text: "Sentence two", voiceId: "af_heart" });
      expect(posted.filter((m) => m.type === "synthesize")).toHaveLength(2);

      // cancelAll atomically increments SharedArrayBuffer AND unblocks pending callers immediately!
      const newGen = synth.cancelAll();
      expect(newGen).toBe(1);
      expect(Atomics.load(capturedCancelCounter!, 0)).toBe(1);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.pcm16Base64).toBe("");
      expect(r2.pcm16Base64).toBe("");

      // New request under generation 1 succeeds cleanly when worker responds
      const p3 = synth.synthesize({ text: "Fresh reply", voiceId: "af_heart" });
      const req3 = posted.at(-1)!;
      expect(req3.generation).toBe(1);
      emitWorkerMessage({
        type: "synthesize-result",
        id: req3.id,
        ok: true,
        result: {
          pcm16Base64: "AAAA",
          sampleRate: 24_000,
          voiceId: "af_heart",
          durationMs: 120,
          synthesisMs: 15,
        },
      });
      await expect(p3).resolves.toMatchObject({ pcm16Base64: "AAAA", durationMs: 120 });

      // Unexpected exit(0) while a synthesis request is pending MUST reject instead of hanging!
      let exitHandler: ((code: number) => void) | null = null;
      const synthExit = new HaloVoiceSynthesizer({
        voiceDirs: [tmpDir],
        useWorker: true,
        workerFactory: () => ({
          postMessage: () => {},
          on: (event, listener) => {
            if (event === "exit") exitHandler = listener as (code: number) => void;
          },
          terminate: vi.fn(async () => 0),
        }),
      });
      const pendingExit = synthExit.synthesize({ text: "will exit 0", voiceId: "af_heart" });
      expect(exitHandler).not.toBeNull();
      (exitHandler as unknown as (code: number) => void)(0);
      await expect(pendingExit).rejects.toThrow("exited unexpectedly with code 0");
      synthExit.dispose();
    } finally {
      synth.dispose();
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts queued work atomically via SharedArrayBuffer inside a REAL Node worker_threads.Worker", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "halo-real-worker-"));
    NodeFS.mkdirSync(NodePath.join(tmpDir, "voices"));
    // Write deliberately invalid ONNX bytes: if the real worker thread tried to load ONNX
    // for a cancelled generation, it would throw instead of returning empty PCM immediately!
    NodeFS.writeFileSync(
      NodePath.join(tmpDir, "model_quantized.onnx"),
      Buffer.from("not-valid-onnx"),
    );
    NodeFS.writeFileSync(
      NodePath.join(tmpDir, "tokenizer.json"),
      JSON.stringify({ model: { vocab: { a: 1 } } }),
    );
    NodeFS.writeFileSync(NodePath.join(tmpDir, "voices", "af_heart.bin"), Buffer.alloc(1024));

    const synth = new HaloVoiceSynthesizer({
      voiceDirs: [tmpDir],
      useWorker: true,
    });

    try {
      // Advance atomic SharedArrayBuffer generation to 1 BEFORE dispatching a stale gen=0 job
      // directly into the real worker thread via SharedArrayBuffer + Atomics.
      const nextGen = synth.cancelAll();
      expect(nextGen).toBe(1);

      // Dispatching a request under stale generation 0 returns empty PCM immediately without loading ONNX
      const staleRes = await synth.synthesize(
        { text: "Should abort atomically", voiceId: "af_heart" },
        { generation: 0 },
      );
      expect(staleRes.pcm16Base64).toBe("");
      expect(staleRes.durationMs).toBe(0);

      // Also verify direct real-worker message round-trip with SharedArrayBuffer atomic abort:
      // spawn the real HaloVoiceWorker.ts directly via worker_threads.Worker!
      const { Worker } = await import("node:worker_threads");
      const workerPath = NodePath.resolve(
        NodePath.dirname(new URL(import.meta.url).pathname),
        "HaloVoiceWorker.ts",
      );
      const cancelBuffer = new SharedArrayBuffer(4);
      const cancelCounter = new Int32Array(cancelBuffer);
      Atomics.store(cancelCounter, 0, 5); // current generation = 5

      const realWorker = new Worker(workerPath, {
        workerData: {
          voiceDir: tmpDir,
          availableVoices: ["af_heart"],
          cancelBuffer,
        },
      });
      try {
        const reply = await new Promise<{
          type: string;
          id: number;
          ok: boolean;
          result?: { pcm16Base64: string; durationMs: number };
        }>((resolve, reject) => {
          realWorker.once("message", resolve);
          realWorker.once("error", reject);
          // Send stale generation 4 (Atomics.load === 5 !== 4) -> worker MUST abort BEFORE loading invalid ONNX!
          realWorker.postMessage({
            type: "synthesize",
            id: 42,
            generation: 4,
            text: "This must never touch ONNX",
            voiceId: "af_heart",
            speed: 1.0,
          });
        });
        expect(reply.type).toBe("synthesize-result");
        expect(reply.id).toBe(42);
        expect(reply.ok).toBe(true);
        expect(reply.result?.pcm16Base64).toBe("");
        expect(reply.result?.durationMs).toBe(0);
      } finally {
        realWorker.postMessage({ type: "dispose" });
        await realWorker.terminate();
      }
    } finally {
      synth.dispose();
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolveHaloVoiceWorkerPath finds bundled halo/HaloVoiceWorker.cjs even when given parent dist-electron path", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "halo-worker-path-"));
    const haloSubDir = NodePath.join(tmpDir, "halo");
    const workerFile = NodePath.join(haloSubDir, "HaloVoiceWorker.cjs");
    NodeFS.mkdirSync(haloSubDir, { recursive: true });
    NodeFS.writeFileSync(workerFile, "// stub worker\n");

    try {
      expect(resolveHaloVoiceWorkerPath(workerFile)).toBe(workerFile);
      expect(resolveHaloVoiceWorkerPath(NodePath.join(tmpDir, "HaloVoiceWorker.cjs"))).toBe(
        workerFile,
      );
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
