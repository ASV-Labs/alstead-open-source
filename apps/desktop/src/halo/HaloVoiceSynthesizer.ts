// @effect-diagnostics nodeBuiltinImport:off - Native ONNX Runtime loads bundled Kokoro model files directly from disk.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import type {
  DesktopHaloVoiceStatus,
  DesktopHaloVoiceSynthesizeInput,
  DesktopHaloVoiceSynthesizeResult,
} from "@alstead/contracts";
import type {
  KokoroWorkerInitData,
  KokoroWorkerLike,
  KokoroWorkerResponse,
} from "./HaloVoiceWorker.ts";

export function resolveHaloVoiceWorkerPath(explicitPath?: string): string | null {
  const candidates: string[] = [];
  const pushWithAsarFallback = (candidate: string) => {
    candidates.push(candidate);
    if (candidate.includes("app.asar") && !candidate.includes("app.asar.unpacked")) {
      candidates.push(candidate.replace("app.asar", "app.asar.unpacked"));
    }
  };
  if (explicitPath?.trim()) {
    const trimmed = explicitPath.trim();
    pushWithAsarFallback(trimmed);
    const dir = NodePath.dirname(trimmed);
    const base = NodePath.basename(trimmed);
    if (NodePath.basename(dir) !== "halo") {
      pushWithAsarFallback(NodePath.join(dir, "halo", base));
    }
  }
  if (typeof __dirname === "string" && __dirname.length > 0) {
    pushWithAsarFallback(NodePath.join(__dirname, "halo", "HaloVoiceWorker.cjs"));
    pushWithAsarFallback(NodePath.join(__dirname, "HaloVoiceWorker.cjs"));
    pushWithAsarFallback(NodePath.join(__dirname, "halo", "HaloVoiceWorker.ts"));
    pushWithAsarFallback(NodePath.join(__dirname, "HaloVoiceWorker.ts"));
  }
  try {
    const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    pushWithAsarFallback(NodePath.join(moduleDir, "halo", "HaloVoiceWorker.cjs"));
    pushWithAsarFallback(NodePath.join(moduleDir, "HaloVoiceWorker.cjs"));
    pushWithAsarFallback(NodePath.join(moduleDir, "halo", "HaloVoiceWorker.ts"));
    pushWithAsarFallback(NodePath.join(moduleDir, "HaloVoiceWorker.ts"));
  } catch {
    // import.meta.url unavailable in CJS bundle; __dirname candidate covers it.
  }
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function createBundledKokoroWorker(
  workerScriptPath: string,
  initData: KokoroWorkerInitData,
): KokoroWorkerLike {
  const worker = new NodeWorkerThreads.Worker(workerScriptPath, {
    workerData: initData,
  });
  worker.unref();
  return worker;
}

const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const KOKORO_MODEL_FILE = "model_quantized.onnx";
const KOKORO_TOKENIZER_FILE = "tokenizer.json";
const KOKORO_SAMPLE_RATE = 24_000;
const KOKORO_STYLE_DIM = 256;
const KOKORO_MAX_STYLE_INDEX = 509;
const KOKORO_MAX_PHONEME_TOKENS = 510;
const DEFAULT_VOICE_ID = "af_heart";
const SENTENCE_PAUSE_SAMPLES = Math.round(KOKORO_SAMPLE_RATE * 0.12);

const PUNCTUATION_SPLIT_RE = /(\s*[;:,.!?¡¿—…"«»“”(){}[\]]+\s*)+/g;

function normalizeTimeOrYear(token: string): string {
  if (token.includes(".")) return token;
  if (token.includes(":")) {
    const parts = token.split(":").map(Number);
    const hours = parts[0] ?? 0;
    const mins = parts[1] ?? 0;
    if (mins === 0) return `${hours} o'clock`;
    if (mins < 10) return `${hours} oh ${mins}`;
    return `${hours} ${mins}`;
  }
  const year = Number.parseInt(token.slice(0, 4), 10);
  if (year < 1100 || year % 1000 < 10) return token;
  const left = token.slice(0, 2);
  const right = Number.parseInt(token.slice(2, 4), 10);
  const suffix = token.endsWith("s") ? "s" : "";
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${suffix}`;
    if (right < 10) return `${left} oh ${right}${suffix}`;
  }
  return `${left} ${right}${suffix}`;
}

function normalizeCurrency(token: string): string {
  const unit = token[0] === "$" ? "dollar" : "pound";
  const rest = token.slice(1);
  if (Number.isNaN(Number(rest))) return `${rest} ${unit}s`;
  if (!token.includes(".")) {
    return `${rest} ${unit}${rest === "1" ? "" : "s"}`;
  }
  const [whole = "0", frac = "0"] = rest.split(".");
  const cents = Number.parseInt(frac.padEnd(2, "0"), 10);
  const subUnit =
    token[0] === "$" ? (cents === 1 ? "cent" : "cents") : cents === 1 ? "penny" : "pence";
  return `${whole} ${unit}${whole === "1" ? "" : "s"} and ${cents} ${subUnit}`;
}

function normalizeDecimal(token: string): string {
  const [whole = "0", frac = "0"] = token.split(".");
  return `${whole} point ${frac.split("").join(" ")}`;
}

/** Normalize English text into clean Kokoro-friendly prose before phonemization. */
export function normalizeKokoroText(raw: string): string {
  return raw
    .replace(
      /\bH(?:\s*\.\s*|\s*-\s*)A(?:\s*\.\s*|\s*-\s*)L(?:\s*\.\s*|\s*-\s*)O\.?(?=$|[\s,;:!?'"’”)\].…])/gi,
      "Halo",
    )
    .replace(/\bHALO\b/g, "Halo")
    .replace(/[‘’]/g, "'")
    .replace(/«/g, "“")
    .replace(/»/g, "”")
    .replace(/[“”]/g, '"')
    .replace(/\(/g, "«")
    .replace(/\)/g, "»")
    .replace(/、/g, ", ")
    .replace(/。/g, ". ")
    .replace(/！/g, "! ")
    .replace(/，/g, ", ")
    .replace(/：/g, ": ")
    .replace(/；/g, "; ")
    .replace(/？/g, "? ")
    .replace(/[^\S \n]/g, " ")
    .replace(/  +/g, " ")
    .replace(/(?<=\n) +(?=\n)/g, "")
    .replace(/\bD[Rr]\.(?= [A-Z])/g, "Doctor")
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, "Mister")
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, "Miss")
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, "Mrs")
    .replace(/\betc\.(?! [A-Z])/gi, "etc")
    .replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, normalizeTimeOrYear)
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(
      /[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi,
      normalizeCurrency,
    )
    .replace(/\d*\.\d+/g, normalizeDecimal)
    .replace(/(?<=\d)-(?=\d)/g, " to ")
    .replace(/(?<=\d)S/g, " S")
    .replace(/(?<=[BCDFGHJ-NP-TV-Z])'?s\b/g, "'S")
    .replace(/(?<=X')S\b/g, "s")
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, "-"))
    .replace(/(?<=[A-Z])\.(?=[A-Z])/gi, "-")
    .trim();
}

/** Split text into synthesis chunks under Kokoro's token ceiling while preserving sentence cadence. */
export function splitKokoroChunks(text: string, maxChars = 320): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 0);
  const chunks: string[] = [];
  let current = "";

  const pushOversized = (part: string) => {
    let remaining = part.trim();
    while (remaining.length > maxChars) {
      let cut = remaining.lastIndexOf(",", maxChars);
      if (cut < maxChars * 0.4) cut = remaining.lastIndexOf(" ", maxChars);
      if (cut < 20) cut = maxChars;
      chunks.push(remaining.slice(0, cut + 1).trim());
      remaining = remaining.slice(cut + 1).trim();
    }
    if (remaining) chunks.push(remaining);
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushOversized(sentence);
      continue;
    }
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChars) {
      current = `${current} ${sentence}`;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Map an IPA phoneme string into Kokoro input_ids `[0, ...ids, 0]`. */
export function tokenizeKokoroPhonemes(
  phonemes: string,
  vocab: Readonly<Record<string, number>>,
): number[] {
  const ids: number[] = [0];
  for (const ch of phonemes) {
    const id = vocab[ch];
    if (typeof id === "number") {
      ids.push(id);
      if (ids.length - 1 >= KOKORO_MAX_PHONEME_TOKENS) {
        break;
      }
    }
  }
  ids.push(0);
  return ids;
}

/** Encode mono float32 waveform (`[-1, 1]`) as base64 signed 16-bit little-endian PCM. */
export function encodeFloat32ToPcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    pcm[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

function splitPunctuationSegments(text: string): Array<{ match: boolean; text: string }> {
  const segments: Array<{ match: boolean; text: string }> = [];
  let cursor = 0;
  for (const match of text.matchAll(PUNCTUATION_SPLIT_RE)) {
    const value = match[0];
    const index = match.index ?? 0;
    if (cursor < index) {
      segments.push({ match: false, text: text.slice(cursor, index) });
    }
    if (value.length > 0) {
      segments.push({ match: true, text: value });
    }
    cursor = index + value.length;
  }
  if (cursor < text.length) {
    segments.push({ match: false, text: text.slice(cursor) });
  }
  return segments;
}

function postProcessPhonemes(raw: string, accentCode: "a" | "b"): string {
  let out = raw
    .replace(/kəkˈoːɹoʊ/g, "kˈoʊkəɹoʊ")
    .replace(/kəkˈɔːɹəʊ/g, "kˈəʊkəɹəʊ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z");
  if (accentCode === "a") {
    out = out.replace(/(?<=nˈaɪn)ti(?!ː)/g, "di");
  }
  return out.trim();
}

export interface HaloVoiceSynthesizerOptions {
  readonly voiceDirs: readonly string[];
  readonly isPackaged?: boolean;
  readonly onWarning?: (message: string, cause?: unknown) => void;
  /** Run ONNX + phonemizer inside a dedicated worker_threads worker (default true when not injected). */
  readonly useWorker?: boolean;
  /** Explicit path to the bundled HaloVoiceWorker.cjs entrypoint (e.g., path.join(dirname, "HaloVoiceWorker.cjs")). */
  readonly workerScriptPath?: string;
  /** Optional worker factory for testing off-main-thread orchestration deterministically. */
  readonly workerFactory?: (initData: KokoroWorkerInitData) => KokoroWorkerLike;
  /** Optional dependency injection for deterministic unit tests without ONNX binaries. */
  readonly injected?: {
    readonly ortModule: OrtModuleLike;
    readonly phonemizerModule: PhonemizerModuleLike;
    readonly session: OrtSessionLike;
    readonly vocab: Record<string, number>;
    readonly voiceEmbeddings: Readonly<Record<string, Float32Array>>;
  };
}

export interface HaloVoiceSynthesizeOptions {
  readonly generation?: number;
  readonly signal?: AbortSignal;
  /** Immediately cancel all prior queued/in-flight synthesis generations before running this request. */
  readonly cancelPrior?: boolean;
}

export interface OrtModuleLike {
  readonly InferenceSession: {
    create: (
      path: string,
      options?: { readonly executionProviders?: readonly string[] },
    ) => Promise<OrtSessionLike>;
  };
  readonly Tensor: new (
    type: "int64" | "float32",
    data: BigInt64Array | Float32Array,
    dims: readonly number[],
  ) => unknown;
}

export interface OrtSessionLike {
  run: (feeds: Record<string, unknown>) => Promise<{
    readonly waveform?: { readonly data: Float32Array };
  }>;
  release?: () => Promise<void>;
}

export interface PhonemizerModuleLike {
  readonly phonemize: (text: string, language?: string) => Promise<string[]>;
}

export class HaloVoiceSynthesizer {
  private readonly voiceDirs: readonly string[];
  private readonly isPackaged: boolean;
  private readonly onWarning: ((message: string, cause?: unknown) => void) | undefined;
  private readonly useWorker: boolean;
  private readonly workerScriptPath: string | undefined;
  private readonly workerFactory:
    | ((initData: KokoroWorkerInitData) => KokoroWorkerLike)
    | undefined;

  private readonly cancelBuffer = new SharedArrayBuffer(4);
  private readonly cancelCounter = new Int32Array(this.cancelBuffer);
  private worker: KokoroWorkerLike | null = null;
  private workerReqSeq = 0;
  private readonly pendingWorkerWarmups = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void }
  >();
  private readonly pendingWorkerSyntheses = new Map<
    number,
    {
      generation: number;
      voiceId: string;
      startedAt: number;
      resolve: (res: DesktopHaloVoiceSynthesizeResult) => void;
      reject: (err: Error) => void;
    }
  >();

  private resolvedDir: string | null | undefined = undefined;
  private availableVoices: string[] = [];
  private ortModule: OrtModuleLike | null = null;
  private phonemizerModule: PhonemizerModuleLike | null = null;
  private session: OrtSessionLike | null = null;
  private vocab: Record<string, number> | null = null;
  private readonly voiceCache = new Map<string, Float32Array>();
  private loadPromise: Promise<void> | null = null;
  private runChain: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private disposed = false;

  constructor(options: HaloVoiceSynthesizerOptions) {
    this.voiceDirs = options.voiceDirs;
    this.isPackaged = options.isPackaged ?? false;
    this.onWarning = options.onWarning;
    this.useWorker = options.injected ? false : (options.useWorker ?? true);
    this.workerScriptPath = options.workerScriptPath;
    this.workerFactory = options.workerFactory;
    if (options.injected) {
      this.ortModule = options.injected.ortModule;
      this.phonemizerModule = options.injected.phonemizerModule;
      this.session = options.injected.session;
      this.vocab = options.injected.vocab;
      this.resolvedDir = "__injected__";
      const ids = Object.keys(options.injected.voiceEmbeddings).sort();
      this.availableVoices = ids;
      for (const [id, embedding] of Object.entries(options.injected.voiceEmbeddings)) {
        this.voiceCache.set(id, embedding);
      }
    }
  }

  get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Advance the atomic cancellation generation token so any queued or prefetched sentences
   * skip phonemization and CPU ONNX inference immediately (both in-process and in worker_threads).
   */
  cancelAll(): number {
    this.generation = Atomics.add(this.cancelCounter, 0, 1) + 1;
    // Immediately unblock callers awaiting stale worker jobs with empty audio.
    for (const [id, pending] of this.pendingWorkerSyntheses) {
      if (pending.generation !== this.generation) {
        this.pendingWorkerSyntheses.delete(id);
        pending.resolve({
          pcm16Base64: "",
          sampleRate: KOKORO_SAMPLE_RATE,
          voiceId: pending.voiceId,
          durationMs: 0,
          synthesisMs: Math.round(performance.now() - pending.startedAt),
          cancelled: true,
        });
      }
    }
    return this.generation;
  }

  private ensureWorker(): KokoroWorkerLike {
    if (this.disposed) {
      throw new Error("HALO voice synthesizer has been disposed.");
    }
    if (this.worker) {
      return this.worker;
    }
    const dir = this.resolveVoiceDir();
    if (!dir) {
      throw new Error("Bundled Kokoro voice model not found.");
    }
    const initData: KokoroWorkerInitData = {
      voiceDir: dir,
      availableVoices: [...this.availableVoices],
      cancelBuffer: this.cancelBuffer,
    };
    const worker = this.workerFactory
      ? this.workerFactory(initData)
      : (() => {
          const resolvedWorkerPath = resolveHaloVoiceWorkerPath(this.workerScriptPath);
          if (!resolvedWorkerPath) {
            throw new Error(
              "Bundled Kokoro TTS worker entrypoint (HaloVoiceWorker.cjs) not found.",
            );
          }
          return createBundledKokoroWorker(resolvedWorkerPath, initData);
        })();
    worker.on("message", (msg: KokoroWorkerResponse) => {
      if (msg.type === "warmup-result") {
        const pending = this.pendingWorkerWarmups.get(msg.id);
        if (!pending) return;
        this.pendingWorkerWarmups.delete(msg.id);
        if (msg.ok) {
          pending.resolve();
        } else {
          pending.reject(new Error(msg.error || "Kokoro worker warmup failed."));
        }
        return;
      }
      if (msg.type === "synthesize-result") {
        const pending = this.pendingWorkerSyntheses.get(msg.id);
        if (!pending) return;
        this.pendingWorkerSyntheses.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Kokoro worker synthesis failed."));
        }
      }
    });
    const failAllPending = (err: Error) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      for (const [id, pending] of this.pendingWorkerWarmups) {
        this.pendingWorkerWarmups.delete(id);
        pending.reject(err);
      }
      for (const [id, pending] of this.pendingWorkerSyntheses) {
        this.pendingWorkerSyntheses.delete(id);
        pending.reject(err);
      }
    };
    worker.on("error", (err: Error) => {
      this.onWarning?.("Kokoro TTS worker thread errored", err);
      failAllPending(err);
    });
    worker.on("exit", (code: number) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      if (
        !this.disposed &&
        (code !== 0 || this.pendingWorkerWarmups.size > 0 || this.pendingWorkerSyntheses.size > 0)
      ) {
        failAllPending(new Error(`Kokoro TTS worker exited unexpectedly with code ${code}.`));
      }
    });
    this.worker = worker;
    return worker;
  }

  private resolveVoiceDir(): string | null {
    if (this.resolvedDir !== undefined) {
      return this.resolvedDir;
    }
    for (const candidate of this.voiceDirs) {
      if (!candidate) continue;
      const modelPath = NodePath.join(candidate, KOKORO_MODEL_FILE);
      const tokPath = NodePath.join(candidate, KOKORO_TOKENIZER_FILE);
      const voicesDir = NodePath.join(candidate, "voices");
      if (
        NodeFS.existsSync(modelPath) &&
        NodeFS.existsSync(tokPath) &&
        NodeFS.existsSync(voicesDir)
      ) {
        try {
          const voices = NodeFS.readdirSync(voicesDir)
            .filter((entry) => entry.endsWith(".bin"))
            .map((entry) => NodePath.basename(entry, ".bin"))
            .sort();
          if (voices.length > 0) {
            this.resolvedDir = candidate;
            this.availableVoices = voices;
            return candidate;
          }
        } catch {
          // Continue searching fallback paths.
        }
      }
    }
    this.resolvedDir = null;
    this.availableVoices = [];
    return null;
  }

  getStatus(): DesktopHaloVoiceStatus {
    const dir = this.resolveVoiceDir();
    if (!dir) {
      return {
        available: false,
        bundled: false,
        modelId: KOKORO_MODEL_ID,
        voices: [],
        reason: "Bundled Kokoro voice assets were not found on disk.",
      };
    }
    if (
      this.useWorker &&
      !this.workerFactory &&
      !resolveHaloVoiceWorkerPath(this.workerScriptPath)
    ) {
      return {
        available: false,
        bundled: this.isPackaged || this.voiceDirs.includes(dir),
        modelId: KOKORO_MODEL_ID,
        voices: this.availableVoices,
        reason: "Bundled Kokoro TTS worker entrypoint (HaloVoiceWorker.cjs) was not found.",
      };
    }
    return {
      available: true,
      bundled: this.isPackaged || this.voiceDirs.includes(dir),
      modelId: KOKORO_MODEL_ID,
      voices: this.availableVoices,
      reason: null,
    };
  }

  private async ensureLoaded(): Promise<void> {
    if (this.disposed) {
      throw new Error("HALO voice synthesizer has been disposed.");
    }
    if (this.session && this.vocab && this.ortModule && this.phonemizerModule) {
      return;
    }
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const dir = this.resolveVoiceDir();
        if (!dir) {
          throw new Error("Bundled Kokoro voice model not found.");
        }
        const [ortMod, phonemizerMod, tokenizerRaw] = await Promise.all([
          import("onnxruntime-node") as unknown as Promise<OrtModuleLike>,
          import("phonemizer") as unknown as Promise<PhonemizerModuleLike>,
          NodeFSP.readFile(NodePath.join(dir, KOKORO_TOKENIZER_FILE), "utf8"),
        ]);
        const parsed = JSON.parse(tokenizerRaw) as { model?: { vocab?: Record<string, number> } };
        const vocab = parsed.model?.vocab;
        if (!vocab || typeof vocab !== "object") {
          throw new Error("Invalid Kokoro tokenizer.json (missing model.vocab).");
        }
        const session = await ortMod.InferenceSession.create(
          NodePath.join(dir, KOKORO_MODEL_FILE),
          { executionProviders: ["cpu"] },
        );
        if (this.disposed) {
          await session.release?.().catch(() => undefined);
          throw new Error("HALO voice synthesizer was disposed during startup.");
        }
        this.ortModule = ortMod;
        this.phonemizerModule = phonemizerMod;
        this.vocab = vocab;
        this.session = session;
      })().catch((error) => {
        this.loadPromise = null;
        this.onWarning?.("Failed to initialize bundled Kokoro TTS engine", error);
        throw error;
      });
    }
    await this.loadPromise;
  }

  async warmup(): Promise<DesktopHaloVoiceStatus> {
    const status = this.getStatus();
    if (!status.available) {
      return status;
    }
    try {
      if (this.useWorker) {
        const worker = this.ensureWorker();
        const id = ++this.workerReqSeq;
        await new Promise<void>((resolve, reject) => {
          this.pendingWorkerWarmups.set(id, { resolve, reject });
          worker.postMessage({ type: "warmup", id });
        });
      } else {
        await this.ensureLoaded();
      }
      return this.getStatus();
    } catch (error) {
      return {
        available: false,
        bundled: status.bundled,
        modelId: KOKORO_MODEL_ID,
        voices: status.voices,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async loadVoiceEmbedding(voiceId: string): Promise<{ id: string; data: Float32Array }> {
    const dir = this.resolveVoiceDir();
    if (!dir) {
      throw new Error("Bundled Kokoro voice assets unavailable.");
    }
    const safeVoiceId = this.availableVoices.includes(voiceId)
      ? voiceId
      : this.availableVoices.includes(DEFAULT_VOICE_ID)
        ? DEFAULT_VOICE_ID
        : this.availableVoices[0]!;
    const cached = this.voiceCache.get(safeVoiceId);
    if (cached) {
      return { id: safeVoiceId, data: cached };
    }
    const raw = await NodeFSP.readFile(NodePath.join(dir, "voices", `${safeVoiceId}.bin`));
    // Copy into an aligned Float32Array backed by its own ArrayBuffer.
    const aligned = new Uint8Array(raw.byteLength);
    aligned.set(raw);
    const floats = new Float32Array(aligned.buffer);
    this.voiceCache.set(safeVoiceId, floats);
    return { id: safeVoiceId, data: floats };
  }

  private async phonemizeChunk(text: string, accentCode: "a" | "b"): Promise<string> {
    const normalized = normalizeKokoroText(text);
    if (!normalized) return "";
    const segments = splitPunctuationSegments(normalized);
    const lang = accentCode === "a" ? "en-us" : "en";
    const parts = await Promise.all(
      segments.map(async (segment) =>
        segment.match
          ? segment.text
          : (await this.phonemizerModule!.phonemize(segment.text, lang)).join(" "),
      ),
    );
    return postProcessPhonemes(parts.join(""), accentCode);
  }

  async synthesize(
    input: DesktopHaloVoiceSynthesizeInput,
    options?: HaloVoiceSynthesizeOptions,
  ): Promise<DesktopHaloVoiceSynthesizeResult> {
    const requestedVoice = input.voiceId?.trim() || DEFAULT_VOICE_ID;
    if (options?.cancelPrior) {
      this.cancelAll();
    }
    const myGeneration = options?.generation ?? this.generation;
    const isCancelled = (): boolean =>
      this.disposed || myGeneration !== this.generation || options?.signal?.aborted === true;

    const emptyResult = (
      voiceId: string,
      startedAt: number,
      cancelled = false,
    ): DesktopHaloVoiceSynthesizeResult => ({
      pcm16Base64: "",
      sampleRate: KOKORO_SAMPLE_RATE,
      voiceId,
      durationMs: 0,
      synthesisMs: Math.round(performance.now() - startedAt),
      ...(cancelled ? { cancelled: true } : {}),
    });

    if (isCancelled()) {
      return emptyResult(requestedVoice, performance.now(), true);
    }

    if (this.useWorker) {
      const startedAt = performance.now();
      const worker = this.ensureWorker();
      const id = ++this.workerReqSeq;
      const rawSpeed = input.speed ?? 1.05;
      const speed = Number.isFinite(rawSpeed) ? Math.min(1.3, Math.max(0.8, rawSpeed)) : 1.05;
      return await new Promise<DesktopHaloVoiceSynthesizeResult>((resolve, reject) => {
        const onAbort = () => {
          const pending = this.pendingWorkerSyntheses.get(id);
          if (!pending) return;
          this.pendingWorkerSyntheses.delete(id);
          if (this.generation === myGeneration) {
            this.cancelAll();
          }
          resolve(emptyResult(requestedVoice, startedAt, true));
        };
        if (options?.signal) {
          if (options.signal.aborted) {
            onAbort();
            return;
          }
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        this.pendingWorkerSyntheses.set(id, {
          generation: myGeneration,
          voiceId: requestedVoice,
          startedAt,
          resolve: (res) => {
            options?.signal?.removeEventListener("abort", onAbort);
            resolve(res);
          },
          reject: (err) => {
            options?.signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        });
        worker.postMessage({
          type: "synthesize",
          id,
          generation: myGeneration,
          text: input.text,
          voiceId: requestedVoice,
          speed,
        });
      });
    }

    const run = async (): Promise<DesktopHaloVoiceSynthesizeResult> => {
      const startedAt = performance.now();
      if (isCancelled()) {
        return emptyResult(requestedVoice, startedAt, true);
      }
      await this.ensureLoaded();
      if (isCancelled()) {
        return emptyResult(requestedVoice, startedAt, true);
      }
      const { id: resolvedVoiceId, data: voiceFloats } =
        await this.loadVoiceEmbedding(requestedVoice);
      if (isCancelled()) {
        return emptyResult(resolvedVoiceId, startedAt, true);
      }
      const accentCode: "a" | "b" = resolvedVoiceId.startsWith("b") ? "b" : "a";
      const rawSpeed = input.speed ?? 1.05;
      const speed = Number.isFinite(rawSpeed) ? Math.min(1.3, Math.max(0.8, rawSpeed)) : 1.05;

      const chunks = splitKokoroChunks(input.text);
      const waveforms: Float32Array[] = [];

      for (const chunk of chunks) {
        if (isCancelled()) {
          return emptyResult(resolvedVoiceId, startedAt, true);
        }
        const phonemes = await this.phonemizeChunk(chunk, accentCode);
        if (isCancelled()) {
          return emptyResult(resolvedVoiceId, startedAt, true);
        }
        if (!phonemes) continue;
        const ids = tokenizeKokoroPhonemes(phonemes, this.vocab!);
        if (ids.length <= 2) continue;

        const styleRow = Math.min(Math.max(ids.length - 2, 0), KOKORO_MAX_STYLE_INDEX);
        const styleOffset = styleRow * KOKORO_STYLE_DIM;
        const styleSlice = voiceFloats.subarray(styleOffset, styleOffset + KOKORO_STYLE_DIM);

        const feeds = {
          input_ids: new this.ortModule!.Tensor("int64", BigInt64Array.from(ids, BigInt), [
            1,
            ids.length,
          ]),
          style: new this.ortModule!.Tensor("float32", styleSlice, [1, KOKORO_STYLE_DIM]),
          speed: new this.ortModule!.Tensor("float32", new Float32Array([speed]), [1]),
        };

        if (isCancelled()) {
          return emptyResult(resolvedVoiceId, startedAt, true);
        }
        const outputs = await this.session!.run(feeds);
        if (isCancelled()) {
          return emptyResult(resolvedVoiceId, startedAt, true);
        }
        const wave = outputs.waveform?.data;
        if (wave && wave.length > 0) {
          waveforms.push(wave);
        }
      }

      if (waveforms.length === 0) {
        return emptyResult(resolvedVoiceId, startedAt);
      }

      let combined: Float32Array;
      if (waveforms.length === 1) {
        combined = waveforms[0]!;
      } else {
        const totalSamples =
          waveforms.reduce((acc, chunk) => acc + chunk.length, 0) +
          SENTENCE_PAUSE_SAMPLES * (waveforms.length - 1);
        combined = new Float32Array(totalSamples);
        let offset = 0;
        for (let i = 0; i < waveforms.length; i += 1) {
          const chunk = waveforms[i]!;
          combined.set(chunk, offset);
          offset += chunk.length;
          if (i < waveforms.length - 1) {
            offset += SENTENCE_PAUSE_SAMPLES;
          }
        }
      }

      const pcm16Base64 = encodeFloat32ToPcm16Base64(combined);
      const durationMs = Math.round((combined.length / KOKORO_SAMPLE_RATE) * 1000);
      const synthesisMs = Math.round(performance.now() - startedAt);
      return {
        pcm16Base64,
        sampleRate: KOKORO_SAMPLE_RATE,
        voiceId: resolvedVoiceId,
        durationMs,
        synthesisMs,
      };
    };

    const next = this.runChain.then(run, run);
    this.runChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  dispose(): void {
    this.disposed = true;
    this.generation = Atomics.add(this.cancelCounter, 0, 1) + 1;
    for (const [id, pending] of this.pendingWorkerWarmups) {
      this.pendingWorkerWarmups.delete(id);
      pending.reject(new Error("HALO voice synthesizer has been disposed."));
    }
    for (const [id, pending] of this.pendingWorkerSyntheses) {
      this.pendingWorkerSyntheses.delete(id);
      pending.resolve({
        pcm16Base64: "",
        sampleRate: KOKORO_SAMPLE_RATE,
        voiceId: pending.voiceId,
        durationMs: 0,
        synthesisMs: Math.round(performance.now() - pending.startedAt),
      });
    }
    const activeWorker = this.worker;
    this.worker = null;
    if (activeWorker) {
      try {
        activeWorker.postMessage({ type: "dispose" });
      } catch {
        // Ignore postMessage errors during teardown.
      }
      void activeWorker.terminate().catch(() => undefined);
    }
    const activeSession = this.session;
    this.session = null;
    this.voiceCache.clear();
    if (activeSession?.release) {
      void activeSession.release().catch(() => undefined);
    }
  }
}
