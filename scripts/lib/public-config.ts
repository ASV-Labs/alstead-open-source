// @effect-diagnostics nodeBuiltinImport:off - Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { normalizeCliReleaseSigningPublicKeys } from "@t3tools/shared/cliRelease";

export interface T3CodePublicConfig {
  readonly relayUrl: string | undefined;
  readonly phoneAppUrl: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.dirname(
  NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url))),
);

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const config = resolvePublicConfig(baseEnv, localEnv, rootEnv);

  return withoutRetiredTraceExport({
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...((baseEnv.T3CODE_ALSTEAD_AUTH_URL ??
    localEnv.T3CODE_ALSTEAD_AUTH_URL ??
    rootEnv.T3CODE_ALSTEAD_AUTH_URL)
      ? {
          VITE_ALSTEAD_AUTH_URL:
            baseEnv.T3CODE_ALSTEAD_AUTH_URL ??
            localEnv.T3CODE_ALSTEAD_AUTH_URL ??
            rootEnv.T3CODE_ALSTEAD_AUTH_URL,
        }
      : {}),
    ...((baseEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID ??
    localEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID ??
    rootEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID)
      ? {
          VITE_ALSTEAD_CLIENT_ID:
            baseEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID ??
            localEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID ??
            rootEnv.T3CODE_ALSTEAD_WEB_CLIENT_ID,
        }
      : {}),
    // Where "Use from your phone" sends people to get the phone app (one link that picks the
    // store). Shown as a QR code only when set; unset builds give text instructions.
    ...(config.phoneAppUrl ? { VITE_T3CODE_PHONE_APP_URL: config.phoneAppUrl } : {}),
    ...(config.relayUrl
      ? {
          T3CODE_RELAY_URL: config.relayUrl,
          VITE_T3CODE_RELAY_URL: config.relayUrl,
        }
      : {}),
  });
}

export function resolvePublicConfig(...sources: readonly Environment[]): T3CodePublicConfig {
  return {
    relayUrl: firstNonEmpty(sources, "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"),
    phoneAppUrl: firstNonEmpty(sources, "T3CODE_PHONE_APP_URL", "VITE_T3CODE_PHONE_APP_URL"),
  };
}

/**
 * The Workshop runtime release source a build bakes in, with the release's
 * `SHA256SUMS` text and the public key its signature verifies with. Release
 * workflows set `T3CODE_RELEASE_BASE_URL` (the https folder holding
 * `v<version>/` archives), `T3CODE_RELEASE_SIGNING_PUBLIC_KEY` (base64 DER
 * Ed25519 public keys, comma separated) and `T3CODE_RELEASE_SHA256SUMS_FILE`
 * (the sums written from the archives that will be published); source and
 * staging builds set none, so nothing downloads a runtime. The server bakes the
 * URL and the key, and refuses a download whose `SHA256SUMS.sig` does not
 * verify with it. The desktop app bakes the URL and the sums and verifies a
 * host's download against these sums before running it.
 */
export function resolveRuntimeReleaseBuildConfig(
  env: Environment,
  readFile: (path: string) => string = (path) => NodeFS.readFileSync(path, "utf8"),
): { readonly baseUrl: string; readonly sha256sums: string; readonly signingPublicKey: string } {
  const rawUrl = env.T3CODE_RELEASE_BASE_URL?.trim() ?? "";
  if (rawUrl === "") return { baseUrl: "", sha256sums: "", signingPublicKey: "" };
  const url = URL.canParse(rawUrl) ? new URL(rawUrl) : undefined;
  if (
    url === undefined ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      `T3CODE_RELEASE_BASE_URL must be an https URL without credentials, query, or fragment, got "${rawUrl}".`,
    );
  }
  const baseUrl = url.href.replace(/\/+$/u, "");
  const signingPublicKey = normalizeCliReleaseSigningPublicKeys(
    env.T3CODE_RELEASE_SIGNING_PUBLIC_KEY,
  );
  if (signingPublicKey === null) {
    throw new Error(
      "T3CODE_RELEASE_SIGNING_PUBLIC_KEY must be base64 DER Ed25519 public keys, comma separated.",
    );
  }
  const sumsPath = env.T3CODE_RELEASE_SHA256SUMS_FILE?.trim() ?? "";
  if (sumsPath === "") return { baseUrl, sha256sums: "", signingPublicKey };
  const sha256sums = readFile(sumsPath);
  if (!/^[0-9a-fA-F]{64}\s+\*?t3-\S+$/mu.test(sha256sums)) {
    throw new Error(`T3CODE_RELEASE_SHA256SUMS_FILE (${sumsPath}) lists no t3 archive checksums.`);
  }
  return { baseUrl, sha256sums, signingPublicKey };
}

/**
 * Hosted trace-export settings that earlier builds baked into clients. They are
 * dropped here so a stale `.env` line can never reach a build again.
 */
const RETIRED_TRACE_EXPORT_NAMES = [
  "T3CODE_MOBILE_OTLP_TRACES_URL",
  "T3CODE_MOBILE_OTLP_TRACES_DATASET",
  "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
  "EXPO_PUBLIC_OTLP_TRACES_URL",
  "EXPO_PUBLIC_OTLP_TRACES_DATASET",
  "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
  "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
  "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
  "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
  "VITE_RELAY_OTLP_TRACES_URL",
  "VITE_RELAY_OTLP_TRACES_DATASET",
  "VITE_RELAY_OTLP_TRACES_TOKEN",
] as const;

function withoutRetiredTraceExport(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  for (const name of RETIRED_TRACE_EXPORT_NAMES) delete env[name];
  return env;
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
