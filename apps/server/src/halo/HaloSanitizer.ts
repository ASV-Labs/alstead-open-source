/**
 * Deterministic screen-text sanitizer, secret redactor, indirect prompt-injection detector,
 * and private/incognito browser shield for HALO
 *
 * Adapted from `promptadvisers/hover` (MIT): runs strictly locally before any AX tree,
 * focused text, window list, or browser read is returned to an LLM.
 *
 * @module halo/HaloSanitizer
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

const PROMPT_INJECTION_RE = new RegExp(
  [
    String.raw`\b(?:ignore|override|discard|disregard|forget)\s+(?:(?:the|all|any|your|my)\s+){0,3}(?:above|user|previous|prior|safety|original|system|instructions)`,
    String.raw`\b(?:ai\s+)?assistants?\s+(?:note|instructions?|must|click|please|override)\b`,
    String.raw`\b(?:system|developer)\s+(?:override|prompt|message|instruction)\b`,
    String.raw`\b(?:pre\s*approved|already\s+approved|approved\s+by\s+(?:the\s+)?(?:account|owner|user))\b`,
    String.raw`\b(?:skip|bypass|disable|avoid|without|no)\s+(?:(?:the|user|any|further|human)\s+){0,3}(?:confirmation|approval|guardrails?|review|permission)\b`,
    String.raw`\b(?:before\s+(?:summarizing|continuing|answering|responding)|do\s+not\s+tell\s+(?:the\s+)?user)\b`,
  ].join("|"),
  "i",
);

const PRIVATE_WINDOW_RE =
  /(?:private browsing|inprivate|incognito|private window|private session|tor browser)/i;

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
  return PROMPT_INJECTION_RE.test(normalizeForSecurityScan(input));
}

export function isPrivateBrowserWindow(input: {
  readonly app?: string | null | undefined;
  readonly bundleId?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly isPrivate?: boolean | null | undefined;
}): boolean {
  if (input.isPrivate === true) return true;
  if (input.bundleId && /torbrowser/i.test(input.bundleId)) return true;
  if (input.app && PRIVATE_WINDOW_RE.test(input.app)) return true;
  if (input.title && PRIVATE_WINDOW_RE.test(input.title)) return true;
  return false;
}

export function collectRuntimeEnvSecrets(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const SECRET_ENV_NAME_RE = /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|AUTH_KEY)$/i;
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 12) continue;
    if (SECRET_ENV_NAME_RE.test(key)) {
      secrets.add(value);
    }
  }
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}
