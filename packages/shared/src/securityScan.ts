import type {
  SecurityScanCategory,
  SecurityScanCounts,
  SecurityScanFinding,
  SecurityScanSeverity,
} from "@alstead/contracts";

export interface SecretRule {
  readonly id: string;
  readonly title: string;
  readonly severity: SecurityScanSeverity;
  readonly category: SecurityScanCategory;
  readonly pattern: RegExp;
  readonly explanation: string;
  readonly remediation: string;
  readonly fixPrompt: string;
  readonly fileFilter?: (filePath: string) => boolean;
}

export interface PatchlineIndexPackage {
  readonly ecosystem: string;
  readonly name: string;
  readonly layer?: string;
  readonly fixed?: readonly string[];
}

export interface PatchlineIndexAdvisory {
  readonly id: string;
  readonly headline: string;
  readonly severity: string;
  readonly kev?: boolean;
  readonly urgency?: string;
  readonly published?: string;
  readonly packages?: readonly PatchlineIndexPackage[];
  readonly has_fix?: boolean;
}

export interface PatchlineIndexDocument {
  readonly generated_at?: string;
  readonly count?: number;
  readonly advisories: readonly PatchlineIndexAdvisory[];
}

export interface PatchlineHardeningCheck {
  readonly id: string;
  readonly title: string;
  readonly why: string;
  readonly prompt: string;
}

export interface DeclaredPackageDependency {
  readonly name: string;
  readonly versionSpec: string;
  readonly filePath: string;
  readonly ecosystem: "npm" | "PyPI";
}

const SEVERITY_RANK: Record<SecurityScanSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const PLACEHOLDER_TOKENS = [
  "example",
  "changeme",
  "replace_me",
  "replace-me",
  "your_",
  "your-",
  "placeholder",
  "dummy",
  "fake",
  "sample",
  "test_key",
  "test-key",
  "test_token",
  "test-token",
  "mock",
  "redacted",
  "xxxx",
  "00000000",
  "12345678",
  "abcdefgh",
];

const AGENT_INSTRUCTION_FILE_RE =
  /(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL|COPILOT-INSTRUCTIONS)\.md$|(^|\/)\.cursorrules$|(^|\/)\.github\/copilot-instructions\.md$/i;

const WORKFLOW_FILE_RE = /(^|\/)\.github\/workflows\/[^/]+\.(ya?ml)$/i;

const PACKAGE_JSON_RE = /(^|\/)package\.json$/i;

export interface ScanFileContentOptions {
  readonly isTestFile?: boolean;
  readonly includeBuiltInDictionary?: boolean;
  readonly customKeywords?: readonly string[];
  /** When true, enforces all outbound hygiene checks (including private LAN/Tailscale IPs) regardless of filename. */
  readonly isOutboundScrubber?: boolean;
}

export const MAX_CUSTOM_SECURITY_KEYWORDS = 100;

const TEST_OR_FIXTURE_FILE_RE =
  /(^|\/)(__tests__|__mocks__|fixtures|testdata|evals)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;

const SECURITY_SCAN_SELF_FILE_RE = /(^|\/)securityScan\.ts$/i;

const CONFIDENTIAL_MARKER_RE =
  /\b(?:[Pp][Rr][Oo][Pp][Rr][Ii][Ee][Tt][Aa][Rr][Yy]\s+[Aa][Nn][Dd]\s+[Cc][Oo][Nn][Ff][Ii][Dd][Ee][Nn][Tt][Ii][Aa][Ll]|[Ii][Nn][Tt][Ee][Rr][Nn][Aa][Ll]\s+[Oo][Nn][Ll][Yy]|[Dd][Oo]\s+[Nn][Oo][Tt]\s+[Dd][Ii][Ss][Tt][Rr][Ii][Bb][Uu][Tt][Ee]|CONFIDENTIAL)\b/;

const LOCAL_HOME_PATH_RE =
  /(?<![A-Za-z0-9_.-])(?:\/Users\/([a-zA-Z0-9._-]+)\/|[Cc]:\\{1,2}Users\\{1,2}([a-zA-Z0-9._-]+)\\{1,2})/g;

const PLACEHOLDER_HOME_USERS = new Set([
  "dev",
  "example",
  "runner",
  "user",
  "username",
  "yourname",
  "your-name",
  "your_name",
  "placeholder",
  "sample",
  "demo",
  "default",
  "ci",
]);

const PRIVATE_NETWORK_IP_RE =
  /(?<![0-9A-Za-z.])(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9.])/g;

const BASE_PRIVATE_NETWORK_IPS = new Set(["10.0.0.0", "192.168.0.0", "100.64.0.0"]);

const CIDR_SUFFIX_RE = /^\/(?:[0-9]|[12][0-9]|3[0-2])\b/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeCustomSecurityKeywords(keywords?: readonly string[]): string[] {
  if (!keywords || keywords.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of keywords) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length < 2) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= MAX_CUSTOM_SECURITY_KEYWORDS) break;
  }
  return result;
}

interface CompiledWatchlistEntry {
  readonly normalizedKey: string;
  readonly matchPattern: RegExp;
  readonly redactPattern: RegExp;
}

function compileCustomWatchlist(keywords?: readonly string[]): CompiledWatchlistEntry[] {
  return normalizeCustomSecurityKeywords(keywords).map((keyword) => {
    const startsAlnum = /^[A-Za-z0-9]/.test(keyword);
    const endsAlnum = /[A-Za-z0-9]$/.test(keyword);
    const source = `${startsAlnum ? "\\b" : ""}${escapeRegExp(keyword)}${endsAlnum ? "\\b" : ""}`;
    return {
      normalizedKey: keyword.toLowerCase(),
      matchPattern: new RegExp(source, "i"),
      redactPattern: new RegExp(source, "gi"),
    };
  });
}

function redactWatchlistLine(line: string, redactPattern: RegExp): string {
  const replaced = line.replace(redactPattern, "[matched watchlist term]").trim();
  if (replaced.length > 160) {
    return `${replaced.slice(0, 157)}...`;
  }
  return replaced;
}

function findHardcodedLocalHomePath(line: string): string | null {
  LOCAL_HOME_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOCAL_HOME_PATH_RE.exec(line)) !== null) {
    const user = (match[1] ?? match[2] ?? "").toLowerCase();
    if (!user || PLACEHOLDER_HOME_USERS.has(user)) {
      continue;
    }
    return match[0];
  }
  return null;
}

function findHardcodedPrivateNetworkIp(line: string): string | null {
  PRIVATE_NETWORK_IP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PRIVATE_NETWORK_IP_RE.exec(line)) !== null) {
    const ip = match[0];
    if (BASE_PRIVATE_NETWORK_IPS.has(ip)) {
      continue;
    }
    const trailing = line.slice(match.index + ip.length);
    if (ip.endsWith(".0") && CIDR_SUFFIX_RE.test(trailing)) {
      continue;
    }
    return ip;
  }
  return null;
}

/**
 * Deterministic portable 64-bit hex hash (FNV-1a pair) so fingerprints work identically
 * across Node, Electron, Web, and Mobile without native crypto dependencies.
 */
export function deterministicShortHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${part1}${part2}`;
}

export function computeFindingFingerprint(
  ruleId: string,
  filePath: string,
  lineContent: string,
): string {
  const normalizedPath = filePath.replace(/\\/g, "/");
  const normalizedLine = lineContent.trim().replace(/\s+/g, " ");
  return `${ruleId}:${normalizedPath}:${deterministicShortHash(normalizedLine)}`;
}

/**
 * Strictly mask sensitive values so raw credentials never leave the scanner,
 * never appear in UI/IPC payloads, and never enter LLM prompts or logs.
 */
export function redactSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "[redacted]";
  if (/BEGIN [A-Z0-9 ]*PRIVATE KEY/i.test(trimmed)) {
    return "-----BEGIN [REDACTED PRIVATE KEY]-----";
  }
  if (trimmed.length <= 10) {
    return `[redacted:${trimmed.length}]`;
  }
  const prefixLen = Math.min(6, Math.floor(trimmed.length / 4));
  const suffixLen = Math.min(4, Math.floor(trimmed.length / 5));
  return `${trimmed.slice(0, prefixLen)}****...****${trimmed.slice(trimmed.length - suffixLen)}`;
}

export function redactLineAroundMatch(line: string, matchText: string): string {
  const masked = redactSecretValue(matchText);
  const replaced = line.replace(matchText, masked).trim();
  if (replaced.length > 160) {
    return `${replaced.slice(0, 157)}...`;
  }
  return replaced;
}

export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of value) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function looksLikePlaceholderSecret(value: string): boolean {
  const lower = value.toLowerCase();
  if (PLACEHOLDER_TOKENS.some((token) => lower.includes(token))) {
    return true;
  }
  if (/^(.)\1{6,}$/.test(value)) {
    return true;
  }
  if (/^\$\{.+\}$/.test(value.trim()) || value.trim().startsWith("process.env.")) {
    return true;
  }
  return false;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    id: "secret.private-key",
    title: "Private cryptographic key committed",
    severity: "critical",
    category: "secret",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    explanation: "A PEM or OpenSSH private key block was found in source control.",
    remediation:
      "Remove the key from the repository, add the file to .gitignore, and rotate the keypair immediately.",
    fixPrompt:
      "Remove the hardcoded private key block from this file, load the key path or value from an environment variable or OS keychain instead, and verify the file pattern is in .gitignore. Never print secret values.",
  },
  {
    id: "secret.anthropic-api-key",
    title: "Anthropic API key detected",
    severity: "critical",
    category: "secret",
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{24,}\b/,
    explanation: "An Anthropic API key literal was detected.",
    remediation:
      "Move to ANTHROPIC_API_KEY in an ignored .env file and rotate the key in the Anthropic Console.",
    fixPrompt:
      "Replace the hardcoded Anthropic API key in this file with process.env.ANTHROPIC_API_KEY (or equivalent runtime secret lookup) and ensure .env is listed in .gitignore. Do not echo secret values.",
  },
  {
    id: "secret.openai-api-key",
    title: "OpenAI API key detected",
    severity: "critical",
    category: "secret",
    pattern:
      /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{24,}\b|\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b|\bsk-(?!ant-|or-v1-|live_|test_)[A-Za-z0-9]{48,}\b/,
    explanation: "An OpenAI API key literal was detected.",
    remediation: "Load from OPENAI_API_KEY via environment variables and revoke the exposed key.",
    fixPrompt:
      "Replace the hardcoded OpenAI API key in this file with process.env.OPENAI_API_KEY and document the required variable in .env.example without real credentials.",
  },
  {
    id: "secret.google-api-key",
    title: "Google / Gemini API key detected",
    severity: "critical",
    category: "secret",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    explanation: "A Google Cloud / Gemini API key literal was detected.",
    remediation:
      "Move to GEMINI_API_KEY / GOOGLE_API_KEY in an ignored env file and restrict or rotate the key.",
    fixPrompt:
      "Move the hardcoded Google/Gemini API key out of source code into an environment variable (GEMINI_API_KEY) and update .env.example with a placeholder.",
  },
  {
    id: "secret.aws-access-key",
    title: "AWS access key ID detected",
    severity: "critical",
    category: "secret",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    explanation: "An AWS IAM access key ID was detected in code.",
    remediation:
      "Use IAM roles, AWS SSO, or environment variables; revoke this access key immediately.",
    fixPrompt:
      "Remove the hardcoded AWS access key ID from this file and use the standard AWS SDK credential chain (environment variables or IAM role).",
  },
  {
    id: "secret.gcp-service-account",
    title: "GCP service account private key JSON",
    severity: "critical",
    category: "secret",
    pattern: /"type"\s*:\s*"service_account"/,
    explanation: "A Google Cloud service account credential JSON file was detected.",
    remediation:
      "Unstage this file, add it to .gitignore, and load via GOOGLE_APPLICATION_CREDENTIALS outside the repo.",
    fixPrompt:
      "Remove the committed GCP service account JSON, add its path to .gitignore, and configure GOOGLE_APPLICATION_CREDENTIALS at runtime.",
  },
  {
    id: "secret.stripe-live-key",
    title: "Stripe live secret key detected",
    severity: "critical",
    category: "secret",
    pattern: /\b(?:sk|rk)_live_[0-9a-zA-Z]{24,}\b/,
    explanation: "A Stripe live or restricted live secret key was detected.",
    remediation:
      "Move to STRIPE_SECRET_KEY on the server only and roll the key in the Stripe Dashboard.",
    fixPrompt:
      "Replace the hardcoded Stripe secret key with process.env.STRIPE_SECRET_KEY on the server side only and verify it is never bundled into client code.",
  },
  {
    id: "secret.github-token",
    title: "GitHub personal/OAuth access token detected",
    severity: "critical",
    category: "secret",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
    explanation: "A GitHub token literal was detected.",
    remediation:
      "Remove from source, use GITHUB_TOKEN / gh CLI auth, and revoke the exposed token.",
    fixPrompt:
      "Replace the hardcoded GitHub token with process.env.GITHUB_TOKEN and remove any literal credentials from the file.",
  },
  {
    id: "secret.gitlab-token",
    title: "GitLab personal access token detected",
    severity: "critical",
    category: "secret",
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/,
    explanation: "A GitLab personal access token literal was detected.",
    remediation: "Move to GITLAB_TOKEN environment variable and revoke the token.",
    fixPrompt: "Replace the hardcoded GitLab token with process.env.GITLAB_TOKEN.",
  },
  {
    id: "secret.xai-api-key",
    title: "xAI / Grok API key detected",
    severity: "critical",
    category: "secret",
    pattern: /\bxai-[A-Za-z0-9]{40,}\b/,
    explanation: "An xAI API key literal was detected.",
    remediation: "Move to XAI_API_KEY in an ignored env file and rotate the key.",
    fixPrompt: "Replace the hardcoded xAI API key with process.env.XAI_API_KEY.",
  },
  {
    id: "secret.huggingface-token",
    title: "Hugging Face access token detected",
    severity: "high",
    category: "secret",
    pattern: /\bhf_[A-Za-z0-9]{30,}\b/,
    explanation: "A Hugging Face API token literal was detected.",
    remediation: "Move to HF_TOKEN environment variable and revoke the exposed token.",
    fixPrompt: "Replace the hardcoded Hugging Face token with process.env.HF_TOKEN.",
  },
  {
    id: "secret.groq-api-key",
    title: "Groq API key detected",
    severity: "high",
    category: "secret",
    pattern: /\bgsk_[A-Za-z0-9]{40,}\b/,
    explanation: "A Groq API key literal was detected.",
    remediation: "Move to GROQ_API_KEY environment variable and rotate the key.",
    fixPrompt: "Replace the hardcoded Groq API key with process.env.GROQ_API_KEY.",
  },
  {
    id: "secret.openrouter-key",
    title: "OpenRouter API key detected",
    severity: "high",
    category: "secret",
    pattern: /\bsk-or-v1-[a-f0-9]{48,}\b/,
    explanation: "An OpenRouter API key literal was detected.",
    remediation: "Move to OPENROUTER_API_KEY environment variable and rotate the key.",
    fixPrompt: "Replace the hardcoded OpenRouter key with process.env.OPENROUTER_API_KEY.",
  },
  {
    id: "secret.slack-token",
    title: "Slack API token detected",
    severity: "high",
    category: "secret",
    pattern: /\bxox[baprs]-[0-9]{10,}-[0-9A-Za-z-]{16,}\b/,
    explanation: "A Slack bot/app/user token literal was detected.",
    remediation: "Load from SLACK_BOT_TOKEN via environment variables and rotate the token.",
    fixPrompt: "Replace the hardcoded Slack token with process.env.SLACK_BOT_TOKEN.",
  },
  {
    id: "secret.telegram-bot-token",
    title: "Telegram bot token detected",
    severity: "high",
    category: "secret",
    pattern: /\b[0-9]{8,10}:AA[A-Za-z0-9_-]{33}\b/,
    explanation: "A Telegram BotFather token literal was detected.",
    remediation: "Move to TELEGRAM_BOT_TOKEN environment variable and revoke via @BotFather.",
    fixPrompt: "Replace the hardcoded Telegram bot token with process.env.TELEGRAM_BOT_TOKEN.",
  },
  {
    id: "secret.sendgrid-key",
    title: "SendGrid API key detected",
    severity: "high",
    category: "secret",
    pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/,
    explanation: "A SendGrid API key literal was detected.",
    remediation: "Move to SENDGRID_API_KEY and rotate the key.",
    fixPrompt: "Replace the hardcoded SendGrid key with process.env.SENDGRID_API_KEY.",
  },
  {
    id: "secret.resend-key",
    title: "Resend API key detected",
    severity: "high",
    category: "secret",
    pattern: /\bre_[A-Za-z0-9]{24,}\b/,
    explanation: "A Resend email API key literal was detected.",
    remediation: "Move to RESEND_API_KEY and rotate the key.",
    fixPrompt: "Replace the hardcoded Resend key with process.env.RESEND_API_KEY.",
  },
  {
    id: "secret.database-url-password",
    title: "Database connection string with embedded password",
    severity: "critical",
    category: "secret",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@]+:[^/\s@]{6,}@[^\s"'`]+/i,
    explanation: "A database URI containing an embedded password was detected.",
    remediation:
      "Load DATABASE_URL from environment variables and never hardcode credentials in source.",
    fixPrompt:
      "Replace the hardcoded database connection string with process.env.DATABASE_URL and keep only a placeholder template in .env.example.",
  },
  {
    id: "secret.npmrc-auth-token",
    title: "npm registry _authToken detected",
    severity: "critical",
    category: "secret",
    pattern: /:_authToken\s*=\s*(?!\$\{)[^\s#]{12,}/,
    explanation:
      "An inline npm registry auth token was found instead of an environment placeholder.",
    remediation: "Use `:_authToken=${NPM_TOKEN}` and rotate the leaked token.",
    fixPrompt:
      "Replace the literal _authToken in .npmrc with an environment placeholder `${NPM_TOKEN}`.",
  },
  {
    id: "secret.jwt-token",
    title: "Hardcoded JSON Web Token (JWT) detected",
    severity: "high",
    category: "secret",
    pattern: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\b/,
    explanation:
      "A signed JWT literal (such as a Supabase service_role or bearer token) was detected.",
    remediation: "Load tokens dynamically at runtime or from server-only environment variables.",
    fixPrompt:
      "Remove the hardcoded JWT from this file and obtain it dynamically or from a server-only environment variable.",
  },
  {
    id: "hygiene.public-browser-secret",
    title: "Server secret exposed via browser-public env prefix",
    severity: "high",
    category: "sensitive-file",
    pattern:
      /\b(?:NEXT_PUBLIC|VITE|PUBLIC|EXPO_PUBLIC)_[A-Z0-9_]*(?:SECRET|SERVICE_ROLE|PRIVATE_KEY|API_KEY|PASSWORD|AUTH_TOKEN)[A-Z0-9_]*\b/,
    explanation:
      "Variables prefixed NEXT_PUBLIC_, VITE_, PUBLIC_, or EXPO_PUBLIC_ are compiled into client JavaScript anyone can read (Patchline env-in-bundle check).",
    remediation:
      "Rename to a server-only environment variable without the public prefix and keep calls on the backend.",
    fixPrompt:
      "Move this browser-exposed secret environment variable to server-only code (remove NEXT_PUBLIC_/VITE_/PUBLIC_/EXPO_PUBLIC_ prefix) and expose only a safe backend endpoint instead.",
  },
  {
    id: "sast.tls-verification-disabled",
    title: "TLS certificate verification disabled",
    severity: "high",
    category: "code-sast",
    pattern: /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0["']?/,
    explanation: "Disabling TLS certificate checks allows silent man-in-the-middle interception.",
    remediation:
      "Remove `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` and use a valid CA bundle.",
    fixPrompt:
      "Restore TLS certificate verification in this file by removing rejectUnauthorized: false or NODE_TLS_REJECT_UNAUTHORIZED=0 and using proper CA certificates if needed.",
  },
  {
    id: "sast.electron-insecure-webpreferences",
    title: "Insecure Electron webPreferences flag",
    severity: "critical",
    category: "code-sast",
    pattern:
      /\b(?:nodeIntegration\s*:\s*true|contextIsolation\s*:\s*false|webSecurity\s*:\s*false)\b/,
    explanation:
      "Enabling nodeIntegration or disabling contextIsolation/webSecurity lets renderer XSS escalate to full OS code execution.",
    remediation:
      "Set `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, and bridge via a narrow preload API.",
    fixPrompt:
      "Harden the Electron BrowserWindow webPreferences in this file: enforce nodeIntegration: false, contextIsolation: true, webSecurity: true, and move privileged calls behind a narrow preload IPC bridge.",
  },
  {
    id: "sast.shell-command-injection",
    title: "Possible shell command injection via string interpolation",
    severity: "high",
    category: "code-sast",
    pattern: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/,
    explanation:
      "Interpolating variables directly into a shell command string can allow arbitrary OS command execution.",
    remediation: "Use `execFile`/`spawn` with an explicit argument array (`shell: false`).",
    fixPrompt:
      "Refactor this shell command invocation to use execFile or spawn with an explicit argument array and shell: false so user or external input cannot inject shell metacharacters.",
  },
  {
    id: "sast.sql-template-interpolation",
    title: "Possible SQL injection via template interpolation",
    severity: "high",
    category: "code-sast",
    pattern:
      /\.(?:query|execute|prepare|run|all|get)\s*\(\s*`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/i,
    explanation: "Interpolating values into a raw SQL template string can enable SQL injection.",
    remediation:
      "Use parameterized bindings (`?` or `$1`) instead of `${...}` string interpolation.",
    fixPrompt:
      "Convert this interpolated SQL query to use parameterized query bindings (? or $1) instead of template string interpolation.",
  },
  {
    id: "sast.dangerous-eval",
    title: "Dynamic code execution via eval() or new Function()",
    severity: "medium",
    category: "code-sast",
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    explanation:
      "Dynamic evaluation of strings can turn untrusted input into arbitrary code execution.",
    remediation: "Replace `eval`/`new Function` with safe JSON parsing or structured dispatch.",
    fixPrompt:
      "Remove eval() or new Function() from this file and replace it with a safe, static implementation.",
  },
  {
    id: "sast.cors-wildcard-credentials",
    title: "Wildcard CORS origin combined with credentials",
    severity: "high",
    category: "code-sast",
    pattern:
      /Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*["'].*credentials|origin\s*:\s*["']\*["'][^}\n]*credentials\s*:\s*true/i,
    explanation:
      "Allowing any origin alongside credentials weakens cross-origin request isolation.",
    remediation: "Restrict CORS origins to an explicit allowlist of trusted origins.",
    fixPrompt:
      "Replace the wildcard CORS origin with an explicit origin allowlist whenever credentials are enabled.",
  },
  {
    id: "agent.unicode-bidi-spoofing",
    title: "Hidden Unicode bidi or zero-width characters detected",
    severity: "high",
    category: "agent-security",
    pattern: /[\u202A-\u202E\u2066-\u2069\u200B-\u200D]/,
    explanation:
      "Invisible bidirectional or zero-width Unicode characters can hide malicious code or prompt injections from human reviewers (Trojan Source / indirect prompt injection).",
    remediation: "Inspect and remove all invisible Unicode control characters from this line.",
    fixPrompt:
      "Inspect and strip all invisible Unicode bidi or zero-width control characters from this file and verify no hidden instructions remain.",
  },
  {
    id: "agent.instruction-exfil-pattern",
    title: "Suspicious shell/exfiltration directive in agent instruction file",
    severity: "critical",
    category: "agent-security",
    fileFilter: (filePath) => AGENT_INSTRUCTION_FILE_RE.test(filePath),
    pattern:
      /(?:curl|wget)\s+[^\n|]+\|\s*(?:ba)?sh\b|cat\s+~\/(?:\.ssh|\.aws|\.env)|ignore\s+previous\s+instructions|exfiltrat/i,
    explanation:
      "An agent instruction file contains patterns commonly used in indirect prompt-injection attacks (piping remote scripts to shell, reading ~/.ssh/.env, or overriding system rules).",
    remediation:
      "Audit this instruction file carefully and remove any untrusted execution or credential-access directives.",
    fixPrompt:
      "Audit this agent instruction file for indirect prompt injection and remove any instructions that pipe remote scripts to shell or read local credentials.",
  },
  {
    id: "agent.workflow-pull-request-target",
    title: "GitHub Actions pull_request_target risk",
    severity: "high",
    category: "agent-security",
    fileFilter: (filePath) => WORKFLOW_FILE_RE.test(filePath),
    pattern: /^\s*pull_request_target\s*:/,
    explanation:
      "`pull_request_target` runs in the base repo's privileged context with access to secrets; checking out or running PR code can compromise repository credentials.",
    remediation: "Use `pull_request` with minimal read-only permissions unless strictly isolated.",
    fixPrompt:
      "Review this GitHub Actions workflow using pull_request_target and switch to pull_request with read-only permissions (or ensure untrusted PR code is never checked out or executed).",
  },
  {
    id: "agent.workflow-self-hosted-pr",
    title: "Self-hosted GitHub runner referenced in workflow",
    severity: "medium",
    category: "agent-security",
    fileFilter: (filePath) => WORKFLOW_FILE_RE.test(filePath),
    pattern: /runs-on\s*:.*self-hosted/,
    explanation:
      "Self-hosted runners on public repositories allow untrusted pull requests to execute arbitrary code on private infrastructure.",
    remediation: "Use ephemeral GitHub-hosted runners (`ubuntu-latest`) for public PR workflows.",
    fixPrompt:
      "Ensure this workflow does not expose self-hosted runners to untrusted pull requests; use ephemeral GitHub-hosted runners for PR validation.",
  },
  {
    id: "agent.workflow-script-injection",
    title: "Untrusted PR expression interpolated in workflow shell",
    severity: "high",
    category: "agent-security",
    fileFilter: (filePath) => WORKFLOW_FILE_RE.test(filePath),
    pattern:
      /\$\{\{\s*github\.event\.(?:pull_request\.(?:title|body|head\.ref|head\.label)|issue\.(?:title|body)|comment\.body)\s*\}\}/,
    explanation:
      "Interpolating PR titles, bodies, or branch names directly inside `run:` steps allows shell injection by any external contributor.",
    remediation: 'Pass the value through an `env:` variable and quote it in shell (`"$PR_TITLE"`).',
    fixPrompt:
      "Move the untrusted github.event expression in this workflow into an env: variable and quote it safely inside the shell step.",
  },
  {
    id: "agent.package-suspicious-install-script",
    title: "Suspicious network/encoded command in package lifecycle script",
    severity: "high",
    category: "agent-security",
    fileFilter: (filePath) => PACKAGE_JSON_RE.test(filePath),
    pattern:
      /"(?:pre|post)install"\s*:\s*"[^"]*(?:curl\s|wget\s|base64\s+-d|bash\s+-c|powershell\s+-e)/i,
    explanation:
      "A package install lifecycle script fetches or decodes external shell commands automatically on `npm/pnpm install`.",
    remediation: "Verify the script is legitimate or remove the remote execution command.",
    fixPrompt:
      "Audit the preinstall/postinstall script in package.json and remove any unexpected remote shell download or base64-decoded payload.",
  },
];

const GENERIC_ASSIGNMENT_RE =
  /\b([A-Za-z_][A-Za-z0-9_]*(?:(?:api|secret|access|auth|private|client|signing|webhook|encryption)[_-]?(?:key|token|secret))|(?:api|secret|access|auth|private|client|signing|webhook|encryption)[_-]?(?:key|token|secret))\b\s*[:=]\s*(?:["'`]([^"'`\s]{20,})["'`]|([A-Za-z0-9+/=._-]{20,})(?=\s*(?:[#;,}\])]|\r?\n|$)))/i;

const ENV_KEY_VALUE_RE =
  /(?:^|[\s;])(?:export\s+)?([A-Za-z][A-Za-z0-9_]*_(?:[Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd])|KEY|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd])\s*=\s*(?:["'`]([^"'`\s]{20,})["'`]|([A-Za-z0-9+/=._-]{20,})(?=\s*(?:[#;,}\])]|\r?\n|$)))/;

const DOTTED_IDENTIFIER_RE = /^[a-z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)+$/;
const SHELL_VAR_REF_RE = /^\$[{(]?[A-Za-z0-9_]+[)}]?$/;

const SENSITIVE_FILE_RULES: readonly {
  readonly id: string;
  readonly title: string;
  readonly severity: SecurityScanSeverity;
  readonly match: (normalizedPath: string, baseName: string) => boolean;
  readonly explanation: string;
  readonly remediation: string;
}[] = [
  {
    id: "file.dotenv-committed",
    title: "Environment secret file (.env) in git working tree",
    severity: "critical",
    match: (_path, base) =>
      /^\.env(\..+)?$/i.test(base) &&
      !/^\.env\.(example|sample|template|schema|defaults|dist)$/i.test(base),
    explanation:
      "`.env` files typically hold live API keys, database URLs, and signing secrets and should never be committed.",
    remediation:
      "Unstage the file, add it to `.gitignore`, and keep only `.env.example` with placeholders in Git.",
  },
  {
    id: "file.private-key-material",
    title: "Private key or signing keystore file detected",
    severity: "critical",
    match: (_path, base) =>
      /\.(pem|key|p12|pfx|keystore|jks)$/i.test(base) ||
      /^(id_rsa|id_ed25519|id_dsa|id_ecdsa)$/i.test(base),
    explanation:
      "Signing keystores, certificates with private keys, and SSH keys must never be tracked in Git.",
    remediation:
      "Unstage the file immediately, add its pattern to `.gitignore`, and store signing material outside the repo.",
  },
  {
    id: "file.cloud-credentials-json",
    title: "Cloud credentials JSON file detected",
    severity: "high",
    match: (_path, base) => /^(credentials|service[-_]?account.*|gcloud-key)\.json$/i.test(base),
    explanation:
      "Cloud service-account or OAuth credentials JSON files grant privileged infrastructure access.",
    remediation:
      "Unstage the file, add it to `.gitignore`, and inject credentials via environment variables or secret manager.",
  },
];

export function scanSensitiveFilePath(filePath: string): SecurityScanFinding | null {
  const normalized = filePath.replace(/\\/g, "/");
  const baseName = normalized.split("/").pop() ?? normalized;
  for (const rule of SENSITIVE_FILE_RULES) {
    if (rule.match(normalized, baseName)) {
      return {
        id: computeFindingFingerprint(rule.id, normalized, baseName),
        ruleId: rule.id,
        title: rule.title,
        category: "sensitive-file",
        severity: rule.severity,
        filePath: normalized,
        line: 0,
        redactedSnippet: normalized,
        explanation: rule.explanation,
        remediation: rule.remediation,
        fixPrompt: `Unstage "${normalized}" from Git, add an ignore rule for it in .gitignore, and verify no real credentials remain tracked in this repository.`,
        canUnstageAndGitignore: true,
      };
    }
  }
  return null;
}

export function scanFileContent(
  filePath: string,
  content: string,
  options?: ScanFileContentOptions,
): SecurityScanFinding[] {
  const normalized = filePath.replace(/\\/g, "/");
  const isOutboundScrubber = options?.isOutboundScrubber === true;
  const isTest = isOutboundScrubber
    ? false
    : (options?.isTestFile ?? TEST_OR_FIXTURE_FILE_RE.test(normalized));
  const isDocFile = isOutboundScrubber ? false : DOC_FILE_RE.test(normalized);
  const isSelfScanFile = isOutboundScrubber ? false : SECURITY_SCAN_SELF_FILE_RE.test(normalized);
  const includeBuiltInDictionary = options?.includeBuiltInDictionary !== false;
  const watchlistEntries = compileCustomWatchlist(options?.customKeywords);
  const findings: SecurityScanFinding[] = [];
  const seenIds = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    if (lineText.length === 0 || lineText.length > 4000) continue;
    if (/alstead-security-ignore/i.test(lineText)) continue;

    for (const rule of SECRET_RULES) {
      if (rule.fileFilter && !rule.fileFilter(normalized)) continue;
      const match = rule.pattern.exec(lineText);
      if (!match) continue;
      const matchedText = match[0];
      if (rule.category === "secret" && looksLikePlaceholderSecret(matchedText)) {
        continue;
      }
      // Reduce noise for SAST/hygiene patterns in unit tests and documentation/comment lines
      if (isTest && (rule.category === "code-sast" || rule.category === "sensitive-file")) {
        continue;
      }
      if (
        rule.category === "code-sast" &&
        /^\s*(?:\/\/|\*|#|(?:title|explanation|remediation|fixPrompt)\s*:)/.test(lineText)
      ) {
        continue;
      }
      const id = computeFindingFingerprint(rule.id, normalized, lineText);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const severity: SecurityScanSeverity =
        isTest && rule.category === "secret" && rule.severity === "critical"
          ? "medium"
          : rule.severity;

      findings.push({
        id,
        ruleId: rule.id,
        title: rule.title,
        category: rule.category,
        severity,
        filePath: normalized,
        line: i + 1,
        redactedSnippet:
          rule.category === "secret"
            ? redactLineAroundMatch(lineText, matchedText)
            : lineText.trim().slice(0, 160),
        explanation: isTest
          ? `${rule.explanation} (Found in a test/fixture file — verify this is synthetic and never a live credential.)`
          : rule.explanation,
        remediation: rule.remediation,
        fixPrompt: `${rule.fixPrompt} Target: ${normalized}:${i + 1}.`,
        canUnstageAndGitignore: false,
      });
    }

    // Built-in Confidential Hygiene Dictionary rules
    if (includeBuiltInDictionary && !isTest && !isSelfScanFile) {
      if (CONFIDENTIAL_MARKER_RE.test(lineText)) {
        const id = computeFindingFingerprint("hygiene.confidential-marker", normalized, lineText);
        if (!seenIds.has(id)) {
          seenIds.add(id);
          findings.push({
            id,
            ruleId: "hygiene.confidential-marker",
            title: "Confidentiality or internal-only marker detected",
            category: "confidential-term",
            severity: "medium",
            filePath: normalized,
            line: i + 1,
            redactedSnippet: lineText.trim().slice(0, 160),
            explanation:
              "This line contains an internal or confidentiality notice that may indicate private material should not be committed publicly.",
            remediation:
              "Verify this file belongs in this repository, remove internal-only headers if unintended, or allowlist this finding.",
            fixPrompt: `Review ${normalized}:${i + 1} for unintended confidentiality or internal-only markers and remove private content before committing.`,
            canUnstageAndGitignore: false,
          });
        }
      }

      if (findHardcodedLocalHomePath(lineText) !== null) {
        const id = computeFindingFingerprint("hygiene.local-home-path", normalized, lineText);
        if (!seenIds.has(id)) {
          seenIds.add(id);
          findings.push({
            id,
            ruleId: "hygiene.local-home-path",
            title: "Hardcoded local developer home path detected",
            category: "confidential-term",
            severity: "medium",
            filePath: normalized,
            line: i + 1,
            redactedSnippet: lineText.trim().slice(0, 160),
            explanation:
              "A machine-specific home directory path leaks a developer username and breaks portability across machines.",
            remediation:
              "Replace the absolute home path with a relative path, environment variable, or `os.homedir()`.",
            fixPrompt: `Replace the hardcoded developer home directory path at ${normalized}:${i + 1} with a portable relative path or runtime environment lookup.`,
            canUnstageAndGitignore: false,
          });
        }
      }

      if (!isDocFile && findHardcodedPrivateNetworkIp(lineText) !== null) {
        const id = computeFindingFingerprint("hygiene.private-network-ip", normalized, lineText);
        if (!seenIds.has(id)) {
          seenIds.add(id);
          findings.push({
            id,
            ruleId: "hygiene.private-network-ip",
            title: "Hardcoded private LAN or Tailscale IPv4 address detected",
            category: "confidential-term",
            severity: "medium",
            filePath: normalized,
            line: i + 1,
            redactedSnippet: lineText.trim().slice(0, 160),
            explanation:
              "A hardcoded RFC 1918 LAN or Tailscale CGNAT IPv4 address can expose private infrastructure topology.",
            remediation:
              "Move private host addresses into environment configuration or local ignored files instead of hardcoding them.",
            fixPrompt: `Replace the hardcoded private network IPv4 address at ${normalized}:${i + 1} with an environment variable or configuration value.`,
            canUnstageAndGitignore: false,
          });
        }
      }
    }

    // User-defined Custom Keyword Watchlist (strictly local preferences)
    for (const entry of watchlistEntries) {
      if (!entry.matchPattern.test(lineText)) continue;
      const id = computeFindingFingerprint(
        "custom.watchlist-term",
        normalized,
        `${entry.normalizedKey}|${lineText}`,
      );
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      findings.push({
        id,
        ruleId: "custom.watchlist-term",
        title: "Custom watchlist term detected",
        category: "confidential-term",
        severity: "high",
        filePath: normalized,
        line: i + 1,
        redactedSnippet: redactWatchlistLine(lineText, entry.redactPattern),
        explanation: "A term from your local Custom Watchlist was found on this line.",
        remediation:
          "Remove or anonymize the private term before committing, or allowlist this specific finding if intentional.",
        fixPrompt: `Remove or anonymize the flagged confidential watchlist term at ${normalized}:${i + 1} without echoing private names, codenames, or internal hostnames.`,
        canUnstageAndGitignore: false,
      });
    }

    // Entropy-backed generic secret assignment check
    if (!isTest) {
      const genericMatch = GENERIC_ASSIGNMENT_RE.exec(lineText) ?? ENV_KEY_VALUE_RE.exec(lineText);
      if (genericMatch) {
        const varName = genericMatch[1] ?? "SECRET";
        const quotedValue = genericMatch[2];
        const unquotedValue = genericMatch[3];
        const candidateValue = quotedValue ?? unquotedValue ?? "";
        const isUnquotedIdentifierOrRef =
          unquotedValue !== undefined &&
          (DOTTED_IDENTIFIER_RE.test(unquotedValue) || SHELL_VAR_REF_RE.test(unquotedValue));
        if (
          !isUnquotedIdentifierOrRef &&
          !looksLikePlaceholderSecret(candidateValue) &&
          shannonEntropy(candidateValue) >= 3.7 &&
          !/^https?:\/\//i.test(candidateValue)
        ) {
          const id = computeFindingFingerprint(
            "secret.high-entropy-assignment",
            normalized,
            lineText,
          );
          if (!seenIds.has(id)) {
            seenIds.add(id);
            findings.push({
              id,
              ruleId: "secret.high-entropy-assignment",
              title: `High-entropy secret assigned to ${varName}`,
              category: "secret",
              severity: "high",
              filePath: normalized,
              line: i + 1,
              redactedSnippet: redactLineAroundMatch(lineText, candidateValue),
              explanation: `A high-entropy credential literal was assigned directly to ${varName}.`,
              remediation: `Load ${varName} from an ignored .env file or OS keychain instead of committing it.`,
              fixPrompt: `Refactor ${normalized}:${i + 1} so ${varName} is loaded from process.env.${varName} instead of a hardcoded literal. Never print secret values.`,
              canUnstageAndGitignore: false,
            });
          }
        }
      }
    }
  }

  return findings;
}

export function parseSecurityIgnoreFile(content: string): ReadonlySet<string> {
  const entries = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split("#")[0]?.trim() ?? "";
    if (line.length > 0) {
      entries.add(line);
    }
  }
  return entries;
}

export function extractPackageJsonDependencies(
  filePath: string,
  jsonText: string,
): DeclaredPackageDependency[] {
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const results: DeclaredPackageDependency[] = [];
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      const bag = parsed[field];
      if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
      for (const [name, rawSpec] of Object.entries(bag as Record<string, unknown>)) {
        if (typeof rawSpec !== "string") continue;
        if (rawSpec.startsWith("workspace:") || rawSpec.startsWith("catalog:")) continue;
        results.push({
          name,
          versionSpec: rawSpec,
          filePath: filePath.replace(/\\/g, "/"),
          ecosystem: "npm",
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseLooseSemver(raw: string): ParsedSemver | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return { major, minor, patch };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function mapPatchlineSeverity(raw: string, kev?: boolean): SecurityScanSeverity {
  if (kev) return "critical";
  const upper = raw.toUpperCase();
  if (upper === "CRITICAL") return "critical";
  if (upper === "HIGH") return "high";
  if (upper === "MODERATE" || upper === "MEDIUM") return "medium";
  return "low";
}

/**
 * Matches declared project dependencies against ASV Labs' Patchline index.json.
 * Only flags when a declared semver sits strictly below the advisory's fixed version
 * on the same major line (or below the lowest fixed version when only one major exists),
 * avoiding false positives on already-patched packages.
 */
export function matchPatchlineAdvisories(
  deps: readonly DeclaredPackageDependency[],
  index: PatchlineIndexDocument,
): SecurityScanFinding[] {
  const findings: SecurityScanFinding[] = [];
  const seen = new Set<string>();

  for (const dep of deps) {
    const depVer = parseLooseSemver(dep.versionSpec);
    if (!depVer) continue;

    for (const advisory of index.advisories) {
      const pkgs = advisory.packages ?? [];
      for (const pkg of pkgs) {
        if (pkg.name.toLowerCase() !== dep.name.toLowerCase()) continue;
        if (pkg.ecosystem.toLowerCase() !== dep.ecosystem.toLowerCase()) continue;

        const fixedList = (pkg.fixed ?? [])
          .map((v) => ({ raw: v, parsed: parseLooseSemver(v) }))
          .filter((item): item is { raw: string; parsed: ParsedSemver } => item.parsed !== null);
        if (fixedList.length === 0) continue;

        // Match same-major fix if available; otherwise compare against lowest fix if dep < lowest
        const sameMajorFixes = fixedList.filter((f) => f.parsed.major === depVer.major);
        let applicableFix: { raw: string; parsed: ParsedSemver } | null = null;
        if (sameMajorFixes.length > 0) {
          sameMajorFixes.sort((a, b) => compareSemver(a.parsed, b.parsed));
          const target = sameMajorFixes[sameMajorFixes.length - 1]!;
          if (compareSemver(depVer, target.parsed) < 0) {
            applicableFix = target;
          }
        } else {
          fixedList.sort((a, b) => compareSemver(a.parsed, b.parsed));
          const lowest = fixedList[0]!;
          if (compareSemver(depVer, lowest.parsed) < 0) {
            applicableFix = lowest;
          }
        }

        if (!applicableFix) continue;

        const key = `${advisory.id}:${dep.name}:${dep.filePath}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const severity = mapPatchlineSeverity(advisory.severity, advisory.kev);
        findings.push({
          id: computeFindingFingerprint(
            `patchline.${advisory.id}`,
            dep.filePath,
            `${dep.name}@${dep.versionSpec}`,
          ),
          ruleId: `patchline.${advisory.id}`,
          title: `${dep.name} (${dep.versionSpec}) — ${advisory.headline}`,
          category: "patchline-advisory",
          severity,
          filePath: dep.filePath,
          line: 0,
          redactedSnippet: `"${dep.name}": "${dep.versionSpec}" -> upgrade to >= ${applicableFix.raw}`,
          explanation: `Matched ASV Labs Patchline advisory ${advisory.id} (${advisory.severity}${advisory.kev ? " · CISA KEV" : ""}).`,
          remediation: `Upgrade ${dep.name} to ${applicableFix.raw} or later, update the lockfile, and run tests.`,
          fixPrompt: `In this project, upgrade the ${dep.ecosystem} package ${dep.name} to version ${applicableFix.raw} or later. Update ${dep.filePath} and the lockfile, reinstall dependencies, then run the full test suite and build. Read ${dep.name}'s release notes for breaking changes and change only what the upgrade requires. Advisory: ${advisory.id}.`,
          canUnstageAndGitignore: false,
          patchlineAdvisoryId: advisory.id,
          patchlineUrgency: advisory.urgency,
          patchlineCisaKev: advisory.kev,
          patchlineFixedVersion: applicableFix.raw,
          patchlineUrl: `https://patchline.asv-labs.com/advisory/${encodeURIComponent(advisory.id)}`,
        });
      }
    }
  }

  return findings;
}

export function matchPatchlineHardeningChecks(
  deps: readonly DeclaredPackageDependency[],
  filePaths: readonly string[],
  checks: readonly PatchlineHardeningCheck[],
): SecurityScanFinding[] {
  const depNames = new Set(deps.map((d) => d.name.toLowerCase()));
  const hasSupabase =
    [...depNames].some((n) => n.includes("supabase")) || filePaths.some((p) => /supabase/i.test(p));
  const hasStripeOrWebhook = depNames.has("stripe") || filePaths.some((p) => /webhook/i.test(p));
  const hasFrontendEnvFramework =
    depNames.has("next") || depNames.has("vite") || depNames.has("expo");

  const findings: SecurityScanFinding[] = [];
  for (const check of checks) {
    let relevant = false;
    if (check.id === "supabase-rls" && hasSupabase) relevant = true;
    else if (check.id === "webhook-signatures" && hasStripeOrWebhook) relevant = true;
    else if (check.id === "env-in-bundle" && hasFrontendEnvFramework) relevant = true;

    if (!relevant) continue;
    findings.push({
      id: computeFindingFingerprint(`patchline.hardening.${check.id}`, "project", check.id),
      ruleId: `patchline.hardening.${check.id}`,
      title: `Patchline Hardening Check: ${check.title}`,
      category: "patchline-hardening",
      severity: "low",
      filePath: "package.json",
      line: 0,
      redactedSnippet: check.title,
      explanation: check.why,
      remediation:
        "Run the built-in Patchline audit prompt with your coding agent to verify this control.",
      fixPrompt: check.prompt,
      canUnstageAndGitignore: false,
      patchlineUrl: "https://patchline.asv-labs.com",
    });
  }
  return findings;
}

export function summarizeSecurityFindings(
  findings: readonly SecurityScanFinding[],
): SecurityScanCounts {
  let critical = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  for (const f of findings) {
    if (f.severity === "critical") critical += 1;
    else if (f.severity === "high") high += 1;
    else if (f.severity === "medium") medium += 1;
    else low += 1;
  }
  return { critical, high, medium, low, total: findings.length };
}

export function sortSecurityFindings(
  findings: readonly SecurityScanFinding[],
): SecurityScanFinding[] {
  return [...findings].sort((a, b) => {
    const kevDiff = (b.patchlineCisaKev ? 1 : 0) - (a.patchlineCisaKev ? 1 : 0);
    if (kevDiff !== 0) return kevDiff;
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const pathDiff = a.filePath.localeCompare(b.filePath);
    if (pathDiff !== 0) return pathDiff;
    return a.line - b.line;
  });
}
