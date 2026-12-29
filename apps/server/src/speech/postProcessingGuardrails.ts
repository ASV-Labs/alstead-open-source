import type { SpeechPostProcessingIntent } from "@alstead/contracts";

const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });

const FILLER_WORDS = new Set([
  "um",
  "uh",
  "uhm",
  "umm",
  "uhh",
  "er",
  "erm",
  "ah",
  "eh",
  "hmm",
  "hm",
  "mm",
  "mmm",
  "mhm",
  "like",
  "so",
  "yeah",
  "okay",
  "ok",
  "well",
  "right",
]);

const LEADING_META_LABEL =
  /^(?:\*{0,2}(?:cleaned transcript|structured prompt|polished prompt|final prompt|prompt|output)\*{0,2}\s*:\s*\n?|here(?:'s| is) (?:the |your )?(?:cleaned transcript|structured prompt|polished prompt|prompt)\s*:\s*\n?)/i;

const CHATBOT_ASSISTANT_OPENER =
  /^(?:sure[,!.]?\s+(?:i can|here(?:'s| is))|i(?:'d| would) be happy to|of course[,!.]?\s+(?:i can|here)|as an ai\b|i cannot (?:fulfill|comply|assist)|i'm sorry,?\s+but i can(?:'t|not))/i;

const MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK = 4;

function comparisonTokens(text: string): string[] {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/\p{P}/gu, " ");
  return Array.from(wordSegmenter.segment(normalized))
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);
}

function countNonFillerWords(tokens: readonly string[]): number {
  return tokens.filter((token) => !FILLER_WORDS.has(token)).length;
}

export function isFillerOnlyTranscript(text: string): boolean {
  return countNonFillerWords(comparisonTokens(text)) === 0;
}

function unwrapOuterCodeFence(rawTranscript: string, output: string): string {
  const trimmed = output.trim();
  if (rawTranscript.includes("```")) return trimmed;
  const match = /^```(?:markdown|md|text|prompt)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

function stripMetaPreamble(rawTranscript: string, output: string): string {
  const trimmed = output.trim();
  if (LEADING_META_LABEL.test(rawTranscript.trim())) return trimmed;
  return trimmed.replace(LEADING_META_LABEL, "").trim();
}

function isDuplicatedLoop(rawTokens: readonly string[], outputTokens: readonly string[]): boolean {
  const half = outputTokens.length / 2;
  if (!Number.isInteger(half) || half < 6) return false;
  for (let i = 0; i < half; i += 1) {
    if (outputTokens[i] !== outputTokens[i + half]) return false;
  }
  const deduplicatedRaw = rawTokens.filter((token, idx, all) => token !== all[idx - 1]);
  const rawCounts = new Map<string, number>();
  for (const token of deduplicatedRaw) {
    rawCounts.set(token, (rawCounts.get(token) ?? 0) + 1);
  }
  let saidTwice = 0;
  for (let i = 0; i < half; i += 1) {
    const token = outputTokens[i]!;
    const remaining = rawCounts.get(token) ?? 0;
    if (remaining < 2) continue;
    rawCounts.set(token, remaining - 2);
    saidTwice += 1;
  }
  return saidTwice * 2 <= half;
}

export type PostProcessingSanitizationResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly fallbackText: string;
      readonly reason: "empty_output" | "duplicated_output" | "chatbot_reply" | "runaway_expansion";
    };

/**
 * Cleans incidental LLM formatting artifacts (outer code fences, meta labels) and rejects
 * hallucinated chatbot replies, empty drops, or runaway duplication by falling back to the
 * original transcript.
 */
export function sanitizePostProcessedTranscript(
  rawTranscript: string,
  candidateOutput: string,
  intent: SpeechPostProcessingIntent = "cleanup",
): PostProcessingSanitizationResult {
  const stripped = unwrapOuterCodeFence(
    rawTranscript,
    stripMetaPreamble(rawTranscript, unwrapOuterCodeFence(rawTranscript, candidateOutput)),
  );
  const rawTokens = comparisonTokens(rawTranscript);
  const outputTokens = comparisonTokens(stripped);

  if (outputTokens.length === 0) {
    if (countNonFillerWords(rawTokens) < MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK) {
      return { ok: true, text: "" };
    }
    return { ok: false, fallbackText: rawTranscript, reason: "empty_output" };
  }

  if (isDuplicatedLoop(rawTokens, outputTokens)) {
    return { ok: false, fallbackText: rawTranscript, reason: "duplicated_output" };
  }

  if (
    CHATBOT_ASSISTANT_OPENER.test(stripped) &&
    !CHATBOT_ASSISTANT_OPENER.test(rawTranscript.trim())
  ) {
    return { ok: false, fallbackText: rawTranscript, reason: "chatbot_reply" };
  }

  const minWordsForRatio = intent === "prompt" ? 12 : 8;
  const maxRatio = intent === "prompt" ? 2.5 : 1.75;
  if (
    rawTokens.length >= minWordsForRatio &&
    outputTokens.length > Math.ceil(rawTokens.length * maxRatio)
  ) {
    return { ok: false, fallbackText: rawTranscript, reason: "runaway_expansion" };
  }

  return { ok: true, text: stripped };
}
