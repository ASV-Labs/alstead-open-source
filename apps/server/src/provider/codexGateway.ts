/**
 * codexGateway — how a Codex instance linked to a model server reaches it through the inference
 * gateway. Codex speaks only the Responses API, so the server must serve it. Experimental: Codex
 * assumes OpenAI's hosted tools and model metadata, which local servers lack.
 *
 * @module provider/codexGateway
 */
import type {
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ServerProviderModel,
} from "@alstead/contracts";
import * as InferenceGateway from "@alstead/provider-core/server/inferenceGateway";
import type { McpProviderSessionConfig } from "@alstead/provider-core/server/mcpSession";
import { createModelCapabilities } from "@alstead/shared/model";
import { compareSemverVersions } from "@alstead/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import { CODEX_FALLBACK_BASE_INSTRUCTIONS } from "./codexFallbackInstructions.ts";

/** Codex reads the bearer from the variable `env_key` names, so it never reaches argv. */
export const CODEX_GATEWAY_TOKEN_ENV = "ALSTEAD_GATEWAY_TOKEN";

export interface CodexGatewayLaunch {
  readonly args: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
}

const tomlString = (value: string) => JSON.stringify(value);

/**
 * Codex's model provider id for a managed server. `t3-` is an internal prefix kept from the
 * upstream fork, the same one Pi and OpenCode use.
 */
const codexGatewayProviderId = (serverId: string) => `t3-${serverId}`;

/** The oldest Codex verified to read `model_catalog_json`; older ones get only a context window. */
const CODEX_MODEL_CATALOG_MIN_VERSION = "0.166.0";

const CODEX_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const CODEX_REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

/** Context windows at or below this threshold enable compact local Codex defaults. */
export const COMPACT_LOCAL_CONTEXT_WINDOW = 65_536;

/** Concise base instructions for compact local models (<= 64K) so initial turns stay well inside budget. */
export const CODEX_COMPACT_LOCAL_BASE_INSTRUCTIONS =
  "You are a concise, precise coding agent running in Codex CLI against a local model. Answer directly and accurately. Only use tools when needed to inspect or edit files or run commands, keep tool outputs brief, and avoid unnecessary preamble.";

const isCompactContextWindow = (contextWindow: number | undefined): boolean =>
  contextWindow !== undefined && contextWindow <= COMPACT_LOCAL_CONTEXT_WINDOW;

/**
 * Codex's model metadata for each served model. Beyond the served window and the efforts the
 * server reports, entries match what Codex assumes for a model it has no metadata for, minus image
 * input, so requests stay as they were apart from those. Compact local models (<= 65,536 context)
 * receive concise base instructions and tighter tool-output truncation to avoid overflowing
 * small local windows.
 */
export function codexModelCatalog(server: InferenceGateway.ManagedInferenceServer) {
  return {
    models: server.models.map((model) => {
      const compact = isCompactContextWindow(model.contextWindow);
      return {
        slug: model.id,
        display_name: model.id,
        ...(model.contextWindow === undefined ? {} : { context_window: model.contextWindow }),
        supported_reasoning_levels: (model.reasoningEfforts ?? [])
          .filter((effort) => CODEX_REASONING_EFFORTS.has(effort))
          .map((effort) => ({ effort, description: effort })),
        shell_type: "unified_exec",
        visibility: "list",
        supported_in_api: true,
        priority: 0,
        base_instructions: compact
          ? CODEX_COMPACT_LOCAL_BASE_INSTRUCTIONS
          : CODEX_FALLBACK_BASE_INSTRUCTIONS,
        support_verbosity: false,
        truncation_policy: { mode: "bytes", limit: compact ? 4_000 : 10_000 },
        supports_parallel_tool_calls: true,
        experimental_supported_tools: [],
        input_modalities: ["text"],
      };
    }),
  };
}

const codexModelCatalogJson = (server: InferenceGateway.ManagedInferenceServer) =>
  JSON.stringify(codexModelCatalog(server));

/**
 * App-server and `exec` take `-c` overrides. Web search is a hosted tool that servers running
 * function tools only reject, and multi-agent spawns agents Workshop does not route. When a local
 * server has a compact context window (<= 65,536), disable host MCP servers, browser/computer-use
 * apps, and cap project docs & auto-compaction so initial turns stay well inside the local window.
 * With a model catalog Codex knows each served model's window; without one it has no metadata for
 * local models, so it is told the smallest window the server serves.
 */
export function codexGatewayLaunch(
  { server, credential }: InferenceGateway.ManagedServerCredential,
  modelCatalogPath?: string,
): CodexGatewayLaunch {
  const provider = codexGatewayProviderId(server.serverId);
  const windows = server.models.flatMap((model) => model.contextWindow ?? []);
  const minWindow = windows.length === 0 ? undefined : Math.min(...windows);
  const compactLocal = isCompactContextWindow(minWindow);
  const autoCompactLimit =
    minWindow === undefined ? undefined : Math.max(4_096, Math.floor(minWindow * 0.75));
  return {
    args: [
      "-c",
      `model_providers.${provider}={name=${tomlString(`${server.displayName} (Alstead Workshop)`)},base_url=${tomlString(credential.baseUrl)},wire_api="responses",env_key=${tomlString(CODEX_GATEWAY_TOKEN_ENV)}}`,
      "-c",
      `model_provider=${tomlString(provider)}`,
      "-c",
      "features.multi_agent=false",
      "-c",
      'web_search="disabled"',
      ...(compactLocal
        ? [
            "-c",
            "features.apps=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "mcp_servers={}",
            "-c",
            "project_doc_max_bytes=8192",
            ...(autoCompactLimit === undefined
              ? []
              : ["-c", `model_auto_compact_token_limit=${autoCompactLimit}`]),
          ]
        : []),
      ...(modelCatalogPath !== undefined
        ? ["-c", `model_catalog_json=${tomlString(modelCatalogPath)}`]
        : minWindow === undefined
          ? []
          : ["-c", `model_context_window=${minWindow}`]),
    ],
    environment: { [CODEX_GATEWAY_TOKEN_ENV]: credential.token },
  };
}

export interface CodexGatewaySource {
  /** Undefined when the instance is not linked to a model server. */
  readonly resolution: Effect.Effect<InferenceGateway.ManagedServerResolution | undefined>;
  /** Codex opens an app-server per thread session, so it uses that session's credential. */
  readonly forSession: (
    mcpSession: McpProviderSessionConfig | undefined,
  ) => Effect.Effect<CodexGatewayLaunch | undefined>;
  /** Text generation borrows a background credential for the scope. */
  readonly forBackground: Effect.Effect<CodexGatewayLaunch | undefined, never, Scope.Scope>;
  /**
   * Why Codex must not run without the gateway right now: its server is managed, so it offers
   * only that server's models, or its instance runs local models. Either way Codex's own sign-in
   * is the cloud. Undefined when Codex may run on its own.
   */
  readonly waitReason: Effect.Effect<string | undefined>;
}

const waitReasonOf = (resolution: InferenceGateway.ManagedServerResolution | undefined) => {
  if (resolution === undefined) return undefined;
  // A session or command without a credential for a ready server (it was relinked meanwhile, or
  // the session has none) must not reach the cloud with the server's model.
  if (resolution.managed) {
    return `Codex has no credential for model server ${resolution.server.displayName} here, so it does not run on its own sign-in instead. Try again.`;
  }
  return resolution.local === true
    ? `${resolution.reason} This Codex runs local models, so it waits for the server instead of using the cloud.`
    : undefined;
};

export interface CodexModelCatalogTarget {
  /** Where catalogs are written, under Workshop's cache. */
  readonly directory: string;
  /** The installed Codex version, when known; the catalog needs a version that reads it. */
  readonly codexVersion: Effect.Effect<string | undefined>;
}

/**
 * Named by content and staged under a temporary name, so a running app-server's catalog never
 * changes under it and concurrent sessions never read a partial file.
 */
const writeCodexModelCatalog = Effect.fn("CodexGateway.writeModelCatalog")(function* (
  target: CodexModelCatalogTarget,
  server: InferenceGateway.ManagedInferenceServer,
) {
  const version = yield* target.codexVersion;
  if (
    version === undefined ||
    compareSemverVersions(version, CODEX_MODEL_CATALOG_MIN_VERSION) < 0
  ) {
    return undefined;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = codexModelCatalogJson(server);
  const catalogPath = path.join(
    target.directory,
    `${server.serverId}-${(Hash.string(content) >>> 0).toString(16)}.json`,
  );
  if (yield* fileSystem.exists(catalogPath)) return catalogPath;
  yield* fileSystem.makeDirectory(target.directory, { recursive: true });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fileSystem.makeTempDirectoryScoped({
        directory: target.directory,
        prefix: ".catalog-",
      });
      const staged = path.join(staging, "catalog.json");
      yield* fileSystem.writeFileString(staged, content);
      yield* fileSystem.rename(staged, catalogPath);
    }),
  );
  return catalogPath;
});

export const unmanagedCodexGatewaySource: CodexGatewaySource = {
  resolution: Effect.undefined,
  forSession: () => Effect.undefined,
  forBackground: Effect.undefined,
  waitReason: Effect.undefined,
};

/**
 * Without the gateway access service (tests, other hosts) Codex runs as before. Thread sessions get
 * a model catalog when given a target; otherwise, or if it cannot be written, they are told a
 * context window instead.
 */
export const makeCodexGatewaySource = Effect.fn("makeCodexGatewaySource")(function* (
  instanceId: ProviderInstanceId,
  catalog?: CodexModelCatalogTarget,
) {
  const access = yield* Effect.serviceOption(InferenceGateway.InferenceGatewayAccess);
  if (Option.isNone(access)) return unmanagedCodexGatewaySource;
  const gateway = access.value;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const catalogPathFor = (server: InferenceGateway.ManagedInferenceServer) =>
    catalog === undefined || Option.isNone(fileSystem) || Option.isNone(path)
      ? Effect.undefined
      : writeCodexModelCatalog(catalog, server).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem.value),
          Effect.provideService(Path.Path, path.value),
          Effect.catch((error) =>
            Effect.logWarning("Codex runs without a model catalog", error).pipe(
              Effect.as(undefined),
            ),
          ),
        );
  return {
    resolution: gateway.resolve(instanceId, "responses"),
    forSession: Effect.fn("CodexGateway.forSession")(function* (mcpSession) {
      const credential = mcpSession?.inferenceGateway;
      if (credential === undefined) return undefined;
      const server = yield* gateway.managedServer(instanceId, "responses");
      if (server?.serverId !== credential.serverId) return undefined;
      return codexGatewayLaunch({ server, credential }, yield* catalogPathFor(server));
    }),
    forBackground: gateway
      .backgroundCredential(instanceId, "responses")
      .pipe(Effect.map((held) => (held === undefined ? undefined : codexGatewayLaunch(held)))),
    waitReason: gateway.resolve(instanceId, "responses").pipe(Effect.map(waitReasonOf)),
  } satisfies CodexGatewaySource;
});

function codexGatewayModelCapabilities(reasoningEfforts: ReadonlyArray<string> | undefined) {
  const validEfforts = (reasoningEfforts ?? []).filter((effort) =>
    CODEX_REASONING_EFFORTS.has(effort),
  );
  const optionDescriptors: ProviderOptionDescriptor[] = [];
  if (validEfforts.length > 0) {
    const defaultEffort = validEfforts.includes("medium") ? "medium" : validEfforts[0]!;
    optionDescriptors.push({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: validEfforts.map((effort) => ({
        id: effort,
        label: CODEX_REASONING_EFFORT_LABELS[effort] ?? effort,
        ...(effort === defaultEffort ? { isDefault: true } : {}),
      })),
      currentValue: defaultEffort,
    });
  }
  return createModelCapabilities({ optionDescriptors });
}

/**
 * A managed instance offers only its server's models, since every thread it opens talks to that
 * server; otherwise the status says why the link is not used.
 */
export function withCodexGatewayStatus<
  Draft extends {
    readonly enabled: boolean;
    readonly message?: string | undefined;
    readonly models: ReadonlyArray<ServerProviderModel>;
  },
>(draft: Draft, resolution: InferenceGateway.ManagedServerResolution | undefined): Draft {
  if (resolution === undefined || !draft.enabled) return draft;
  if (!resolution.managed) {
    // Codex on its own uses its sign-in, which is the cloud; a local instance waits instead.
    const note = resolution.local
      ? `${resolution.reason} Codex waits for it instead of running in the cloud.`
      : `${resolution.reason} Codex runs on its own sign-in.`;
    return {
      ...draft,
      message: draft.message ? `${draft.message} ${note}` : note,
      ...(resolution.local ? { models: [] } : {}),
    };
  }
  const { serverId, displayName, models } = resolution.server;
  return {
    ...draft,
    message: `Experimental: Codex runs on ${displayName} as ${codexGatewayProviderId(serverId)} through Alstead Workshop's gateway.`,
    models: models.map((model, index) => ({
      slug: model.id,
      name: model.id,
      subProvider: displayName,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: codexGatewayModelCapabilities(model.reasoningEfforts),
    })),
  };
}
