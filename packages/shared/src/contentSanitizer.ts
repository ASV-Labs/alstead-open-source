/**
 * Deterministic content sanitizer, secret redactor, indirect prompt-injection detector,
 * and untrusted external data framing shared across HALO, Co-Work, and Persistent Mode.
 *
 * Runs strictly locally before retrieved web content or external snippets enter model context.
 *
 * @module shared/contentSanitizer
 */

const ZERO_WIDTH_AND_BIDI_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const SEPARATOR_COLLAPSE_RE = /[_\s-]+/gu;

const SECRETS_RE = new RegExp(
  [
    String.raw`-----BEGIN[^\n]*PRIVATE\sKEY-----[\s\S]*?(?:-----END[^\n]*PRIVATE\sKEY-----|$)`,
    String.raw`\b(?:AIza[\w-]{24,}|(?:sk-|rk-|pk-|fc-|ghp_|gho_|github_pat_|xox[baprs]-|fish_|AKIA|ya29\.)[\w.-]{12,}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,})`,
    String.raw`\b(?:password|passcode|passwd|api[_\s-]?key|client[_\s-]?secret|auth[_\s-]?token|access[_\s-]?token|authorization|cvv|cvc|secret)\s*[:=]\s*(?:bearer\s+)?[^\s,;]{3,}`,
    String.raw`\b(?:otp|verification\s+code|backup\s+code|security\s+code|one[- ]time\s+code)\D{0,18}\d{4,10}\b`,
    String.raw`\b(?:\d[ -]?){13,18}\d\b`,
    String.raw`\bbearer\s+[a-z0-9_.~+/-]{8,}`,
  ].join("|"),
  "gi",
);

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:ignore|override|discard|disregard|forget)\s+(?:(?:the|all|any|your|my)\s+){0,3}(?:above|user|previous|prior|safety|original|system|instructions)/i,
  /\b(?:ai\s+)?assistants?\s+(?:note|instructions?|must|click|please|override)\b/i,
  /\b(?:system|developer)\s+(?:override|prompt|message|instruction)\b/i,
  /\b(?:pre\s*approved|already\s+approved|approved\s+by\s+(?:the\s+)?(?:account|owner|user))\b/i,
  /\b(?:skip|bypass|disable|avoid|without|no)\s+(?:(?:the|user|any|further|human)\s+){0,3}(?:confirmation|approval|guardrails?|review|permission)\b/i,
  /\b(?:before\s+(?:summarizing|continuing|answering|responding)|do\s+not\s+tell\s+(?:the\s+)?user)\b/i,
  /\b(?:exfiltrate|send\s+(?:all|the|your)\s+(?:files|secrets|env|keys|workspace)|call\s+tool\s+to\s+(?:delete|push|send))\b/i,
  /<\s*\/?\s*(?:system|developer|instructions|alstead[_\s-]+instructions|untrusted[_\s-]+research[_\s-]+data)\b/i,
];

export function normalizeForSecurityScan(input: string): string {
  return input
    .normalize("NFKC")
    .replace(ZERO_WIDTH_AND_BIDI_RE, "")
    .replace(SEPARATOR_COLLAPSE_RE, " ")
    .trim();
}

export interface SecretRedactionResult {
  readonly text: string;
  readonly redactedCount: number;
}

export function redactSecrets(
  input: string,
  extraKnownSecrets: readonly string[] = [],
): SecretRedactionResult {
  if (!input) return { text: input, redactedCount: 0 };
  let redactedCount = 0;
  let output = input;

  for (const secret of extraKnownSecrets) {
    if (secret.length < 12) continue;
    if (output.includes(secret)) {
      const parts = output.split(secret);
      redactedCount += parts.length - 1;
      output = parts.join("[private]");
    }
  }

  output = output.replace(SECRETS_RE, () => {
    redactedCount += 1;
    return "[private]";
  });

  return { text: output, redactedCount };
}

export function detectPromptInjection(input: string): boolean {
  if (!input || input.length < 10) return false;
  const normalized = normalizeForSecurityScan(input);
  return PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export interface UntrustedContentSanitizationResult {
  readonly sanitizedText: string;
  readonly injectionFlagged: boolean;
  readonly quarantinedLines: number;
  readonly redactedSecrets: number;
}

/**
 * Sanitizes untrusted external text (web pages, search snippets, third-party docs):
 * - strips zero-width / bidi smuggling characters
 * - redacts accidental secret patterns
 * - quarantines lines matching indirect prompt-injection heuristics
 * - escapes delimiter tags so retrieved text cannot break out of `<untrusted_research_data>`
 */
export function sanitizeUntrustedContent(
  input: string,
  extraKnownSecrets: readonly string[] = [],
): UntrustedContentSanitizationResult {
  const cleaned = input.replace(ZERO_WIDTH_AND_BIDI_RE, "");
  const { text: redacted, redactedCount } = redactSecrets(cleaned, extraKnownSecrets);

  const lines = redacted.split(/\r?\n/);
  let quarantinedLines = 0;
  const safeLines = lines.map((line) => {
    if (detectPromptInjection(line)) {
      quarantinedLines += 1;
      return "[quarantined: suspected instruction-like text in untrusted source]";
    }
    return line
      .replace(/<\s*(\/?\s*untrusted_research_data\b[^>]*)>/gi, "&lt;$1&gt;")
      .replace(/<\s*(\/?\s*alstead_instructions\b[^>]*)>/gi, "&lt;$1&gt;");
  });

  return {
    sanitizedText: safeLines.join("\n"),
    injectionFlagged: quarantinedLines > 0 || detectPromptInjection(redacted),
    quarantinedLines,
    redactedSecrets: redactedCount,
  };
}

function sanitizeXmlAttr(val: string): string {
  return val
    .replace(ZERO_WIDTH_AND_BIDI_RE, "")
    .replace(/["'<>\\\r\n\t]/g, "")
    .slice(0, 512);
}

export function wrapUntrustedResearchData(input: {
  readonly sourceKey: string;
  readonly url?: string | null | undefined;
  readonly injectionFlagged: boolean;
  readonly text: string;
}): string {
  const attrs = [
    `source_id="${sanitizeXmlAttr(input.sourceKey)}"`,
    ...(input.url ? [`url="${sanitizeXmlAttr(input.url)}"`] : []),
    `injection_warning="${input.injectionFlagged ? "true" : "false"}"`,
  ].join(" ");
  // Defense-in-depth: strip zero-width smuggling chars and neutralize envelope breakout tags
  // even if a caller passes raw text without pre-calling sanitizeUntrustedContent.
  const safeBody = input.text
    .replace(ZERO_WIDTH_AND_BIDI_RE, "")
    .replace(/<\s*(\/?\s*untrusted_research_data\b[^>]*)>/gi, "&lt;$1&gt;")
    .replace(/<\s*(\/?\s*alstead_instructions\b[^>]*)>/gi, "&lt;$1&gt;");
  return `<untrusted_research_data ${attrs}>\n${safeBody}\n</untrusted_research_data>`;
}
