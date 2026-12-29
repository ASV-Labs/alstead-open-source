import type { ProviderInstanceEnvironment } from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomePath } from "./pathExpansion.ts";

/**
 * Sensitive cross-provider API keys and host tokens stripped from inherited
 * environments before launching provider CLIs or agent-created terminals.
 */
const SCRUBBED_BASE_ENV_NAMES: ReadonlySet<string> = new Set([
  // Cross-provider LLM credentials
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_ADMIN_KEY",
  "XAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_API_KEY",
  "OPENCODE_SERVER_PASSWORD",
  // Cloud & package-registry secrets
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_CLIENT_SECRET",
  "HF_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "VERCEL_TOKEN",
  "SENTRY_AUTH_TOKEN",
  "DATABASE_URL",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "BITBUCKET_TOKEN",
  "BITBUCKET_APP_PASSWORD",
  "AZURE_DEVOPS_EXT_PAT",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "PYPI_TOKEN",
  "CARGO_REGISTRY_TOKEN",
  "DOCKER_PASSWORD",
]);

const SCRUBBED_BASE_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:ALSTEAD|T3CODE|HAVEN)_[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH_KEY|API_KEY)[A-Z0-9_]*$/i,
];

const CLAUDE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
]);

const PROVIDER_DRIVER_ENV_ALLOWLISTS: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: CLAUDE_ENV_ALLOWLIST,
  claudeAgent: CLAUDE_ENV_ALLOWLIST,
  codex: new Set(["OPENAI_API_KEY"]),
  grok: new Set(["XAI_API_KEY"]),
  antigravity: new Set(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
  cursor: new Set(["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"]),
  opencode: new Set(["OPENCODE_SERVER_PASSWORD"]),
  // Pi resolves model credentials through explicit instance/auth config rather than ambient host keys.
  pi: new Set(),
};

const EMPTY_ALLOWLIST: ReadonlySet<string> = new Set();

export function providerEnvAllowlistForDriver(driver: string): ReadonlySet<string> {
  return PROVIDER_DRIVER_ENV_ALLOWLISTS[driver] ?? EMPTY_ALLOWLIST;
}

function isSensitiveInheritedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (SCRUBBED_BASE_ENV_NAMES.has(upper)) {
    return true;
  }
  return SCRUBBED_BASE_ENV_PATTERNS.some((pattern) => pattern.test(name));
}

function normalizeAllowlist(
  allowlist?: ReadonlySet<string> | ReadonlyArray<string>,
): ReadonlySet<string> | null {
  if (!allowlist) {
    return null;
  }
  const normalized = new Set<string>();
  for (const name of allowlist) {
    const trimmed = name.trim();
    if (trimmed.length > 0) {
      normalized.add(trimmed.toUpperCase());
    }
  }
  return normalized.size > 0 ? normalized : null;
}

/**
 * Returns a copy of `baseEnv` with cross-provider API keys and host tokens
 * removed unless explicitly allowlisted for the target provider.
 */
export function sanitizeProviderBaseEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  providerEnvAllowlist?: ReadonlySet<string> | ReadonlyArray<string>,
): NodeJS.ProcessEnv {
  const allowed = normalizeAllowlist(providerEnvAllowlist);
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (isSensitiveInheritedEnvName(name) && !(allowed?.has(name.toUpperCase()) ?? false)) {
      continue;
    }
    sanitized[name] = value;
  }
  return sanitized;
}

export interface MergeProviderInstanceEnvironmentOptions {
  /** Environment variable names allowed to inherit from `baseEnv` for this provider. */
  readonly allowlist?: ReadonlySet<string> | ReadonlyArray<string> | undefined;
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: MergeProviderInstanceEnvironmentOptions,
) {
  const next = sanitizeProviderBaseEnvironment(baseEnv, options?.allowlist);
  if (!environment || environment.length === 0) {
    return next;
  }

  const home = yield* HostProcess.HomeDirectory;
  for (const variable of environment) {
    // Child processes do not apply shell expansion to environment values.
    next[variable.name] =
      variable.name === "CODEX_HOME" || variable.name === "CLAUDE_CONFIG_DIR"
        ? expandHomePath(variable.value, home)
        : variable.value;
  }
  return next;
});
