import type { SpeechPostProcessingIntent } from "@alstead/contracts";

const quoteCue = (cue: string) => JSON.stringify(cue);

const ENVELOPE_TAGS = [
  "transcript",
  "composer_before",
  "composer_selection",
  "composer_after",
  "system",
] as const;

/**
 * Escapes XML envelope tag boundaries inside untrusted transcript or draft content
 * so spoken text cannot break out of `<transcript>` or composer context blocks.
 */
export function escapeTranscriptionEnvelope(raw: string): string {
  const tagPattern = new RegExp(`<(\\s*/?\\s*(?:${ENVELOPE_TAGS.join("|")})\\s*)>`, "gi");
  return raw.replace(tagPattern, "&lt;$1>");
}

/** Builds the post-processing prompt: instructions, the transcript, and the draft around the insertion point. */
export function buildTranscriptionPostProcessingPrompt(
  instructions: string,
  transcript: string,
  draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  },
  correctionCue = "",
  intent: SpeechPostProcessingIntent = "cleanup",
): string {
  const cue = correctionCue.trim();
  const cueInstructions = cue
    ? `\n\nCorrection cue: ${quoteCue(cue)}. Only when this cue clearly marks a spoken self-correction, apply the correction the speaker made and omit the cue from the result. The correction may revise, add to, or retract earlier speech. Preserve everything else. If the cue is an intended part of the sentence, keep it. Use the surrounding context to decide; do not assume every occurrence is a correction.`
    : "";
  const cursor = Math.max(0, Math.min(draft.selection.start, draft.text.length));
  const selectionEnd = Math.max(cursor, Math.min(draft.selection.end, draft.text.length));
  const replacesSelection = selectionEnd > cursor;
  const placement = replacesSelection
    ? "The transcript will replace composer_selection between composer_before and composer_after. Use the selected text only as context for terminology and references; it will not remain in the draft. Do not preserve or copy it into the result unless the new speech itself says it."
    : "The transcript will be inserted at the cursor between composer_before and composer_after.";
  const safeTranscript = escapeTranscriptionEnvelope(transcript);
  const safeBefore = escapeTranscriptionEnvelope(draft.text.slice(0, cursor));
  const safeAfter = escapeTranscriptionEnvelope(draft.text.slice(selectionEnd));
  const selectionBlock = replacesSelection
    ? `\n<composer_selection>\n${escapeTranscriptionEnvelope(draft.text.slice(cursor, selectionEnd))}\n</composer_selection>`
    : "";
  const draftGuidance =
    intent === "prompt"
      ? `${placement} Use the composer draft and insertion position to resolve terminology, references, and whether this is a standalone prompt or a short local insert. Do not repeat existing composer text, do not invent details the speaker did not mention, and do not answer the prompt. Return only the structured prompt text ready to insert.`
      : `${placement} Use the composer draft and insertion position to resolve ambiguity and correct likely recognition errors in the transcript. The draft can clarify the topic, references, terminology, and how the new speech fits with nearby text. Prefer an interpretation supported by the draft when the speech plausibly matches it. Do not invent content, change clear speech, or include existing composer text in the result. Return only the cleaned transcript.`;
  return `${instructions}${cueInstructions}

<transcript>
${safeTranscript}
</transcript>

${draftGuidance}
<composer_before>
${safeBefore}
</composer_before>${selectionBlock}
<composer_after>
${safeAfter}
</composer_after>`;
}
