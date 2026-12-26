// @effect-diagnostics nodeBuiltinImport:off - Dedicated Node worker_threads entrypoint for off-main-thread Kokoro ONNX TTS.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import type { DesktopHaloVoiceSynthesizeResult } from "@alstead/contracts";

export interface KokoroWorkerInitData {
  readonly voiceDir: string;
  readonly availableVoices: readonly string[];
  readonly cancelBuffer: SharedArrayBuffer;
}

export type KokoroWorkerRequest =
  | { readonly type: "warmup"; readonly id: number }
  | {
      readonly type: "synthesize";
      readonly id: number;
      readonly generation: number;
      readonly text: string;
      readonly voiceId: string;
      readonly speed: number;
    }
  | { readonly type: "dispose" };

export type KokoroWorkerResponse =
  | {
      readonly type: "warmup-result";
      readonly id: number;
      readonly ok: boolean;
      readonly error?: string;
    }
  | {
      readonly type: "synthesize-result";
      readonly id: number;
      readonly ok: true;
      readonly result: DesktopHaloVoiceSynthesizeResult;
    }
  | {
      readonly type: "synthesize-result";
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

export interface KokoroWorkerLike {
  postMessage(message: KokoroWorkerRequest): void;
  on(event: "message", listener: (msg: KokoroWorkerResponse) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

const KOKORO_MODEL_FILE = "model_quantized.onnx";
const KOKORO_TOKENIZER_FILE = "tokenizer.json";
const KOKORO_SAMPLE_RATE = 24_000;
const KOKORO_STYLE_DIM = 256;
const KOKORO_MAX_STYLE_INDEX = 509;
const KOKORO_MAX_PHONEME_TOKENS = 510;
const DEFAULT_VOICE_ID = "af_heart";
const SENTENCE_PAUSE_SAMPLES = Math.round(KOKORO_SAMPLE_RATE * 0.12);
const PUNCTUATION_SPLIT_RE = /(\s*[;:,.!?¡¿—…"«»“”(){}[\]]+\s*)+/g;

interface WorkerOrtModule {
  readonly InferenceSession: {
    create: (
      modelPath: string,
      options?: { readonly executionProviders?: readonly string[] },
    ) => Promise<WorkerOrtSession>;
  };
  readonly Tensor: new (
    type: "int64" | "float32",
    data: BigInt64Array | Float32Array,
    dims: readonly number[],
  ) => unknown;
}

interface WorkerOrtSession {
  run: (feeds: Record<string, unknown>) => Promise<{
    readonly waveform?: { readonly data: Float32Array };
  }>;
  release?: () => Promise<void>;
}

interface WorkerPhonemizerModule {
  readonly phonemize: (text: string, language?: string) => Promise<string[]>;
}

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

function normalizeKokoroText(raw: string): string {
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

function splitKokoroChunks(text: string, maxChars = 320): string[] {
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
    if (!current) current = sentence;
    else if (current.length + 1 + sentence.length <= maxChars) current = `${current} ${sentence}`;
    else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitPunctuationSegments(text: string): Array<{ match: boolean; text: string }> {
  const segments: Array<{ match: boolean; text: string }> = [];
  let cursor = 0;
  for (const match of text.matchAll(PUNCTUATION_SPLIT_RE)) {
    const value = match[0];
    const index = match.index ?? 0;
    if (cursor < index) segments.push({ match: false, text: text.slice(cursor, index) });
    if (value.length > 0) segments.push({ match: true, text: value });
    cursor = index + value.length;
  }
  if (cursor < text.length) segments.push({ match: false, text: text.slice(cursor) });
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
  if (accentCode === "a") out = out.replace(/(?<=nˈaɪn)ti(?!ː)/g, "di");
  return out.trim();
}

function tokenizeKokoroPhonemes(
  phonemes: string,
  vocab: Readonly<Record<string, number>>,
): number[] {
  const ids: number[] = [0];
  for (const ch of phonemes) {
    const id = vocab[ch];
    if (typeof id === "number") {
      ids.push(id);
      if (ids.length - 1 >= KOKORO_MAX_PHONEME_TOKENS) break;
    }
  }
  ids.push(0);
  return ids;
}

function encodeFloat32ToPcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    pcm[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

function runWorkerMain(): void {
  const port = NodeWorkerThreads.parentPort;
  const initData = NodeWorkerThreads.workerData as KokoroWorkerInitData | undefined;
  if (!port || !initData || !(initData.cancelBuffer instanceof SharedArrayBuffer)) {
    return;
  }

  const cancelCounter = new Int32Array(initData.cancelBuffer);
  const voiceDir = initData.voiceDir;
  const availableVoices = [...initData.availableVoices];

  let ortModule: WorkerOrtModule | null = null;
  let phonemizerModule: WorkerPhonemizerModule | null = null;
  let session: WorkerOrtSession | null = null;
  let vocab: Record<string, number> | null = null;
  let loadPromise: Promise<void> | null = null;
  let disposed = false;
  const voiceCache = new Map<string, Float32Array>();
  let runChain: Promise<unknown> = Promise.resolve();

  const isCancelled = (gen: number): boolean => disposed || Atomics.load(cancelCounter, 0) !== gen;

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

  const ensureLoaded = async (): Promise<void> => {
    if (disposed) throw new Error("Voice synthesizer worker has been disposed.");
    if (session && vocab && ortModule && phonemizerModule) return;
    if (!loadPromise) {
      loadPromise = (async () => {
        const [ortMod, phonemizerMod, tokenizerRaw] = await Promise.all([
          import("onnxruntime-node") as unknown as Promise<WorkerOrtModule>,
          import("phonemizer") as unknown as Promise<WorkerPhonemizerModule>,
          NodeFSP.readFile(NodePath.join(voiceDir, KOKORO_TOKENIZER_FILE), "utf8"),
        ]);
        const parsed = JSON.parse(tokenizerRaw) as { model?: { vocab?: Record<string, number> } };
        const nextVocab = parsed.model?.vocab;
        if (!nextVocab || typeof nextVocab !== "object") {
          throw new Error("Invalid Kokoro tokenizer.json (missing model.vocab).");
        }
        const nextSession = await ortMod.InferenceSession.create(
          NodePath.join(voiceDir, KOKORO_MODEL_FILE),
          { executionProviders: ["cpu"] },
        );
        if (disposed) {
          await nextSession.release?.().catch(() => undefined);
          throw new Error("Voice synthesizer worker was disposed during startup.");
        }
        ortModule = ortMod;
        phonemizerModule = phonemizerMod;
        vocab = nextVocab;
        session = nextSession;
      })().catch((err) => {
        loadPromise = null;
        throw err;
      });
    }
    await loadPromise;
  };

  const loadVoiceEmbedding = async (
    voiceId: string,
  ): Promise<{ id: string; data: Float32Array }> => {
    const safeVoiceId = availableVoices.includes(voiceId)
      ? voiceId
      : availableVoices.includes(DEFAULT_VOICE_ID)
        ? DEFAULT_VOICE_ID
        : availableVoices[0]!;
    const cached = voiceCache.get(safeVoiceId);
    if (cached) return { id: safeVoiceId, data: cached };
    const raw = await NodeFSP.readFile(NodePath.join(voiceDir, "voices", `${safeVoiceId}.bin`));
    const aligned = new Uint8Array(raw.byteLength);
    aligned.set(raw);
    const floats = new Float32Array(aligned.buffer);
    voiceCache.set(safeVoiceId, floats);
    return { id: safeVoiceId, data: floats };
  };

  const phonemizeChunk = async (text: string, accentCode: "a" | "b"): Promise<string> => {
    const normalized = normalizeKokoroText(text);
    if (!normalized) return "";
    const segments = splitPunctuationSegments(normalized);
    const lang = accentCode === "a" ? "en-us" : "en";
    const parts = await Promise.all(
      segments.map(async (segment) =>
        segment.match
          ? segment.text
          : (await phonemizerModule!.phonemize(segment.text, lang)).join(" "),
      ),
    );
    return postProcessPhonemes(parts.join(""), accentCode);
  };

  const handleSynthesize = async (
    msg: Extract<KokoroWorkerRequest, { type: "synthesize" }>,
  ): Promise<DesktopHaloVoiceSynthesizeResult> => {
    const startedAt = performance.now();
    const requestedVoice = msg.voiceId.trim() || DEFAULT_VOICE_ID;
    if (isCancelled(msg.generation)) return emptyResult(requestedVoice, startedAt, true);
    await ensureLoaded();
    if (isCancelled(msg.generation)) return emptyResult(requestedVoice, startedAt, true);
    const loadedVoice = await loadVoiceEmbedding(requestedVoice);
    if (isCancelled(msg.generation)) return emptyResult(loadedVoice.id, startedAt, true);

    const accentCode: "a" | "b" = loadedVoice.id.startsWith("b") ? "b" : "a";
    const rawSpeed = msg.speed;
    const speed = Number.isFinite(rawSpeed) ? Math.min(1.3, Math.max(0.8, rawSpeed)) : 1.05;
    const chunks = splitKokoroChunks(msg.text);
    const waveforms: Float32Array[] = [];

    for (const chunk of chunks) {
      if (isCancelled(msg.generation)) return emptyResult(loadedVoice.id, startedAt, true);
      const phonemes = await phonemizeChunk(chunk, accentCode);
      if (isCancelled(msg.generation)) return emptyResult(loadedVoice.id, startedAt, true);
      if (!phonemes) continue;
      const ids = tokenizeKokoroPhonemes(phonemes, vocab!);
      if (ids.length <= 2) continue;

      const styleRow = Math.min(Math.max(ids.length - 2, 0), KOKORO_MAX_STYLE_INDEX);
      const styleOffset = styleRow * KOKORO_STYLE_DIM;
      const styleSlice = loadedVoice.data.subarray(styleOffset, styleOffset + KOKORO_STYLE_DIM);
      const feeds = {
        input_ids: new ortModule!.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
        style: new ortModule!.Tensor("float32", styleSlice, [1, KOKORO_STYLE_DIM]),
        speed: new ortModule!.Tensor("float32", new Float32Array([speed]), [1]),
      };

      if (isCancelled(msg.generation)) return emptyResult(loadedVoice.id, startedAt, true);
      const outputs = await session!.run(feeds);
      if (isCancelled(msg.generation)) return emptyResult(loadedVoice.id, startedAt, true);
      const wave = outputs.waveform?.data;
      if (wave && wave.length > 0) waveforms.push(wave);
    }

    if (waveforms.length === 0) return emptyResult(loadedVoice.id, startedAt);
    let combined: Float32Array;
    if (waveforms.length === 1) {
      combined = waveforms[0]!;
    } else {
      const totalSamples =
        waveforms.reduce((acc, c) => acc + c.length, 0) +
        SENTENCE_PAUSE_SAMPLES * (waveforms.length - 1);
      combined = new Float32Array(totalSamples);
      let offset = 0;
      for (let i = 0; i < waveforms.length; i += 1) {
        const c = waveforms[i]!;
        combined.set(c, offset);
        offset += c.length;
        if (i < waveforms.length - 1) offset += SENTENCE_PAUSE_SAMPLES;
      }
    }
    return {
      pcm16Base64: encodeFloat32ToPcm16Base64(combined),
      sampleRate: KOKORO_SAMPLE_RATE,
      voiceId: loadedVoice.id,
      durationMs: Math.round((combined.length / KOKORO_SAMPLE_RATE) * 1000),
      synthesisMs: Math.round(performance.now() - startedAt),
    };
  };

  port.on("message", (msg: KokoroWorkerRequest) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "dispose") {
      disposed = true;
      const s = session;
      session = null;
      voiceCache.clear();
      void s?.release?.().catch(() => undefined);
      port.close();
      return;
    }
    if (msg.type === "warmup") {
      const run = async () => {
        try {
          await ensureLoaded();
          port.postMessage({
            type: "warmup-result",
            id: msg.id,
            ok: true,
          } satisfies KokoroWorkerResponse);
        } catch (err) {
          port.postMessage({
            type: "warmup-result",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          } satisfies KokoroWorkerResponse);
        }
      };
      runChain = runChain.then(run, run);
      return;
    }
    if (msg.type === "synthesize") {
      const run = async () => {
        try {
          const result = await handleSynthesize(msg);
          port.postMessage({
            type: "synthesize-result",
            id: msg.id,
            ok: true,
            result,
          } satisfies KokoroWorkerResponse);
        } catch (err) {
          port.postMessage({
            type: "synthesize-result",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          } satisfies KokoroWorkerResponse);
        }
      };
      runChain = runChain.then(run, run);
    }
  });
}

if (!NodeWorkerThreads.isMainThread) {
  runWorkerMain();
}
