#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
/**
 * Replays small fake threads on a Claude, Codex or Pi model to check T3's MCP tool use. A trimmed
 * harness capture supplies the prompt and native tools; a cheap model plays the shell. See
 * README.md for how to run it and add cases.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextRecord,
  DeviceOperationError,
  DeviceSummary,
  OrchestratorMcpTaskRole,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { taskPrompt } from "../../apps/server/src/mcp/OrchestratorMcpService.ts";
import { PullRequestState } from "@t3tools/contracts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { buildCodexAdditionalContext } from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import {
  PullRequestsToolkit,
  PullRequestWatchFromSubagentError,
} from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { proxyConfig } from "../shared/proxy.ts";
import {
  FULL_TOOL_PROFILE,
  loadToolProfile,
  TOOL_PROFILES,
  type ToolProfileSelection,
} from "./tool-profile.ts";
import {
  type ChatReplay,
  chatMessages,
  chatTool,
  fromChatCompletion,
  isOpenAiCompatible,
  type OpenAiCompatibleModel,
  PI_CWD,
  PI_DIRECT_TOOLS,
  PI_TOOL_NAMES,
  piToolSearch,
  piToolSearchResult,
  piNativeTools,
  piSystemPrompt,
  type PiTemplate,
  servedModel,
} from "./pi.ts";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  codexLocalCall,
  codexLocalCallName,
  codexLocalOutput,
  codexLocalPriorInput,
  codexLocalT3Name,
  codexLocalTools,
  gatewayRequest,
  gatewayStream,
} from "./codex-local.ts";
import {
  executeOpenCode,
  OPENCODE_TOOL_NAMES,
  openCodeInput,
  openCodeModels,
  openCodePriorCall,
  openCodeSearchCommand,
  type OpenCodeSearchItem,
  openCodeSystem,
  openCodeToolsHash,
} from "./opencode.ts";
import {
  type CallMetrics,
  emptyValidity,
  harnessPrompt,
  localSummary,
  noteInvalid,
  reportedTtft,
  schemaProblem,
  staticPrefixHash,
  type Validity,
} from "./harness-metrics.ts";
import { DeviceExpect, gradeDevice } from "./device-grading.ts";
import { addressSecrets, reportMarkdown, runReport } from "./report.ts";
import {
  chatCompletionFromEvents,
  EventStreamReader,
  responseFromEvents,
  streamError,
} from "./stream.ts";
import {
  AGENT_DEVICE_SHELL,
  deviceFailure,
  type DeviceTools,
  isDeviceTool,
  launcherHelp,
  makeDeviceTools,
} from "./devices.ts";
import {
  argvForm,
  compileCasePattern,
  gradeSecret,
  scriptSources,
  SecretExpect,
  secretDiagnostics,
} from "./secret-grading.ts";
/** Agent models by id, with the display name a harness gives them. */
const MODELS = {
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-opus-5-5": "Opus 5.5",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-astra": "GPT-6 Astra",
} as const;
type CloudModel = keyof typeof MODELS;
/** `openai-compatible:<id>` replays a Pi capture against `--base-url`, such as a local GLM. */
type Model = CloudModel | OpenAiCompatibleModel;
/** GPT models replay a Codex capture through CLIProxyAPI, cloud ones a Claude Code capture. */
const isCodex = (model: Model): model is Extract<Model, `gpt-${string}`> =>
  model.startsWith("gpt-");

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// USD per million tokens. Cache writes use the 5-minute rate.
const PRICES = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
type PricedModel = keyof typeof PRICES;
/** GPT models that can play the shell through CLIProxyAPI, when no Anthropic key is at hand. */
const PROXY_SHELL_MODELS = ["gpt-6-luna", "gpt-6.1-terra"] as const;
type ShellModel = PricedModel | (typeof PROXY_SHELL_MODELS)[number] | OpenAiCompatibleModel;
const isPricedModel = (model: string): model is PricedModel => model in PRICES;
const T3_PREFIX = "mcp__t3-code__";
const RUNTIME_MARKER = "<runtime_info>";
const TOOL_LOADED = "Tool loaded.";

class EvalToolCallError extends Schema.TaggedError<EvalToolCallError>()("EvalToolCallError", {
  tool: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.tool} tool call failed.`;
  }
}
const DEFERRED_LIST =
  /(The following deferred tools are now available via ToolSearch\.[^\n]*\n)((?:[^\n]+\n)*)/;
const MODEL_LINE = /You are powered by the model named .+?\. The exact model ID is [\w.-]+\./;
// API keys can be billed differently for requests that open with Claude Code's identity line,
// so every copy of it becomes a neutral line. The rest of the captured prompt is unchanged.
const IDENTITY =
  /You are Claude Code, Anthropic's official CLI for Claude(?:, running within the Claude Agent SDK)?\./g;
const NEUTRAL_IDENTITY = "You are an AI coding agent running in the user's terminal.";

type Block = { readonly type: string; readonly [key: string]: unknown };
type ApiMessage = { readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Block> };
type ApiTool = { readonly name: string; readonly [key: string]: unknown };
type Usage = Record<keyof (typeof PRICES)[PricedModel], number>;
type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  /** The tool_use id, when the call was a tool use of its own. */
  readonly id?: string;
  /** Once answered: whether the agent saw an error, and the result text it saw. */
  failed?: boolean;
  output?: string;
};
export type SampleRun = {
  readonly calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  /** The agent's final answer: its last response's text, if it ended its turn. */
  readonly finalText?: string;
  /** PRs linked to the thread when the sample ends, by the agent or by T3. */
  readonly linked?: ReadonlyArray<string>;
  /** The `agent-device` commands T3's device_open returned, prior turns included. */
  readonly launchers?: ReadonlyArray<string>;
};

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const PriorToolCall = Schema.Struct({
  tool: Schema.String,
  input: Schema.Unknown,
  /** For a device tool, `"default"` runs the call on the world's devices for T3's result. */
  result: Schema.Unknown,
  /** Repository-relative file whose current contents supply this tool result. */
  resultFile: Schema.optional(Schema.String),
});

/**
 * One expected call. `args` match partially: `~text` is a case-insensitive substring,
 * `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths.
 */
const McpToolUseCall = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
type McpToolUseCall = typeof McpToolUseCall.Type;

/** Grading rules. Tool names are bare: `delegate_task`, `Bash`, `Agent`. */
const McpToolUseExpect = Schema.Struct({
  /** Each entry needs one matching call. */
  calls: Schema.optional(Schema.Array(McpToolUseCall)),
  /** Each entry matches a different call, and no call matches two entries; tool names are exact. */
  distinctCalls: Schema.optional(Schema.Array(McpToolUseCall)),
  /** No call may match any entry. */
  callsMustNot: Schema.optional(Schema.Array(McpToolUseCall)),
  notCalls: Schema.optional(Schema.Array(Schema.String)),
  /** First calls of these tools happen in this order. */
  order: Schema.optional(Schema.Array(Schema.String)),
  minCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  maxCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /**
   * One `args`-style value per new top-level thread the agent asks for, by `t3_thread_launch` or a
   * `create_threads` entry. Each matches a different thread's request; no other thread is asked for.
   */
  newThreads: Schema.optional(Schema.Array(Schema.Unknown)),
  /** The last step with tool calls includes this tool, then the turn ends. */
  endsTurnAfter: Schema.optional(Schema.String),
  /**
   * Regexes that no shell command may match. In a case with `secret` checks, a command also carries
   * the source of the scripts it runs that the agent wrote earlier in the sample.
   */
  shellMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes that some shell command must match, each. */
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the agent's visible text. */
  textMust: Schema.optional(Schema.Array(Schema.String)),
  textMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the final answer: the last response's text, once the turn ended. */
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  /** Each entry matches a PR URL linked at the end, as `args` values match. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /** The PR numbers linked at the end, exactly. */
  linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
  /** Device manager checks: child briefs, simulator UI over the shell, failures, recordings. */
  device: Schema.optional(DeviceExpect),
  /**
   * Secret checks: chat asks in text and question tools, where fixture values went, and how the
   * files request_secret returned were read. See `SecretExpect` in secret-grading.ts.
   */
  secret: Schema.optional(SecretExpect),
});

/**
 * The agent's machine, as the shell simulator and the gitStatus reminder see it. Only these keys
 * are typed; others (files, diff, prs, pages) are free-form facts for the simulator.
 */
const McpToolUseWorld = Schema.StructWithRest(
  Schema.Struct({
    /** GitHub `owner/name`. Defaults to `acme/app`. */
    repo: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
    /** `git status --short` lines. */
    status: Schema.optional(Schema.String),
    /** Newest first. On a branch other than main, these are the commits main lacks. */
    commits: Schema.optional(
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ sha: Schema.String, subject: Schema.String }), Rest),
      ),
    ),
    /** Simulators and emulators. With them, T3's device tools answer from this world. */
    devices: Schema.optional(Schema.Array(DeviceSummary)),
    /** Labels of the SSH device hosts in `devices`, by id. The local host always exists. */
    deviceHosts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * agent-device sessions that prior turns started, by device id, with the app `open` put in
     * each. Otherwise a device's session starts at its launcher's first `open` in the sample.
     */
    agentDeviceSessions: Schema.optional(
      Schema.Record(Schema.String, Schema.Struct({ app: Schema.optional(Schema.String) })),
    ),
    /**
     * Hosts whose hub fails to list devices, by id, with the error, such as F1's
     * `{"_tag": "DeviceOperationError", "operation": "list", "reason": "request_failed", "cause": null}`.
     * T3 marks each one failed on every call and lists none of its devices.
     */
    deviceDiscoveryFailures: Schema.optional(Schema.Record(Schema.String, DeviceOperationError)),
    /** false: agent device access is off. T3 denies every device call and drops its device text. */
    deviceAgentAccess: Schema.optional(Schema.Boolean),
    /** Every capture reaches T3 with adb screencap's warning ahead of the PNG: T3 reports 0×0. */
    deviceInvalidCapture: Schema.optional(Schema.Boolean),
    /** Devices another thread's agent-device session holds, by device id: that thread's id. */
    deviceOwners: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** PRs already linked to the thread, with the state T3 last saw. */
    linkedPullRequests: Schema.optional(
      Schema.Array(
        Schema.Struct({ number: Schema.Number, state: PullRequestState, title: Schema.String }),
      ),
    ),
  }),
  Rest,
);

/** One fake thread, one JSON object per line in a case file. */
export const McpToolUseCase = Schema.Struct({
  id: Schema.String,
  area: Schema.String,
  kind: Schema.Literals(["bad", "guard", "control"]),
  pattern: Schema.String,
  experience: Schema.String,
  rule: Schema.optional(Schema.String),
  privacy: Schema.optional(Schema.Literals(["commit-safe", "private"])),
  setup: Schema.Struct({
    role: Schema.Literals(["top", "delegated-child", "native-subagent"]),
    /** Runs only on this harness, for cases whose right answer depends on it. */
    harness: Schema.optional(Schema.Literals(["claude", "codex"])),
    /** delegate_task `role` for a delegated child. T3 builds the child's first message from it. */
    delegateRole: Schema.optional(OrchestratorMcpTaskRole),
    context: Schema.optional(Schema.String),
    priorTurns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.optional(Schema.String),
          toolCalls: Schema.optional(Schema.Array(PriorToolCall)),
        }),
      ),
    ),
    world: Schema.optional(McpToolUseWorld),
    /**
     * Canned tool results by bare name, T3 or native. `"default"` uses the runner's result. For a
     * device tool, a T3 `DeviceError` (`{"_tag": ..., "cause": null}`) fails it inside T3.
     */
    mocks: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** Regexes on one part of a shell command. A match wins over the shell simulator. */
    shellMocks: Schema.optional(
      Schema.Array(Schema.Struct({ match: Schema.String, output: Schema.String })),
    ),
  }),
  /** Empty to resume a top-level thread after its last tool result. */
  prompt: Schema.String,
  /** Records for the context chips `prompt` links, projected as T3 sends them. */
  promptContext: Schema.optional(Schema.Struct({ records: Schema.Array(ComposerContextRecord) })),
  expect: McpToolUseExpect,
  /** Model calls this case may need. Overrides `--max-steps`. */
  maxSteps: Schema.optional(Schema.Number),
  source: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  notes: Schema.optional(Schema.String),
});
export type McpToolUseCase = typeof McpToolUseCase.Type;
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Content = Schema.Union([Schema.String, Schema.Array(AnyBlock)]);
const MessagesRequest = Schema.Struct({
  system: Schema.optional(Content),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Content })),
  tools: Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), Rest)),
});
// A CLIProxyAPI capture keeps the Anthropic body at request.provider_native.
const Capture = Schema.Struct({ request: Schema.Struct({ provider_native: MessagesRequest }) });
const ResponsesRequest = Schema.StructWithRest(
  Schema.Struct({
    input: Schema.Array(AnyBlock),
    reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
  }),
  Rest,
);
const CodexCapture = Schema.Struct({
  request: Schema.Struct({ provider_native: ResponsesRequest }),
});
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
});
const isToolUse = Schema.is(ToolUse);
const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const ApiResponse = Schema.Struct({
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addUsage = (total: Usage, usage: typeof ApiResponse.Type.usage) => {
  total.input += usage.input_tokens;
  total.output += usage.output_tokens;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
};

const text = (value: string): Block => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
const toolResult = (id: string, content: unknown): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content: valueText(content),
});
const texts = (content: typeof Content.Type) =>
  typeof content === "string" ? [content] : content.flatMap((block) => block.text ?? []);
const isT3Name = (name: string) => name.startsWith(T3_PREFIX) || name.startsWith("mcp__t3_code__");
const hasTool = (tools: ReadonlyArray<ApiTool>, name: string) =>
  tools.some((tool) => tool.name === name);

/** Grading name: T3 tools lose their MCP prefix, native tools keep the part after the last `_`. */
const CODEX_NAMES: Readonly<Record<string, string>> = {
  exec_command: "Bash",
  shell_command: "Bash",
  shell: "Bash",
  spawn_agent: "Agent",
  apply_patch: "Edit",
  request_user_input: "AskUserQuestion",
  request_user_input_async: "AskUserQuestion",
  write_stdin: "write_stdin",
  web__run: "WebFetch",
};
export const normalizeToolName = (name: string) => {
  const bare = name.slice(name.lastIndexOf(".") + 1);
  return isT3Name(bare)
    ? bare.slice(T3_PREFIX.length)
    : (CODEX_NAMES[bare] ??
        PI_TOOL_NAMES[bare] ??
        OPENCODE_TOOL_NAMES[bare] ??
        bare.slice(bare.lastIndexOf("_") + 1));
};
export const normalizeToolInput = (name: string, raw: unknown) => {
  const decode = t3InputDecoders.get(normalizeToolName(name));
  if (decode !== undefined) return Option.getOrElse(decode(raw), () => raw);
  const input = openCodeInput(name.slice(name.lastIndexOf(".") + 1), raw);
  return normalizeToolName(name) === "Bash" && isRecord(input)
    ? { ...input, command: input.command ?? input.cmd }
    : typeof input === "string" && normalizeToolName(name) === "Edit"
      ? { patch: input }
      : input;
};

// McpHttpServer advertises each tool's JSON schema, and Claude Code passes the MCP name,
// description, and schema through unchanged.
const t3SourceTools: ReadonlyArray<Tool.Any> = [
  OrchestratorToolkit,
  ThreadToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  EnvironmentToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  PreviewToolkit,
  DeviceToolkit,
  HtmlToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));
// McpHttpServer decodes arguments with each tool's JSON codec, which drops undeclared keys.
const t3InputDecoders = new Map(
  t3SourceTools.map((tool) => [
    tool.name,
    Schema.decodeUnknownOption(
      Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
    ),
  ]),
);
const t3Tools: ReadonlyArray<ApiTool> = t3SourceTools.map((tool) => ({
  name: `${T3_PREFIX}${tool.name}`,
  description: Tool.getDescription(tool) ?? "",
  input_schema: Tool.getJsonSchema(tool),
}));
// Claude Code loads a tool whose `_meta` sets anthropic/alwaysLoad up front instead of deferring it.
const alwaysLoaded = new Set(
  t3SourceTools
    .filter((tool) => {
      const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
      return meta !== undefined && meta["anthropic/alwaysLoad"] === true;
    })
    .map((tool) => `${T3_PREFIX}${tool.name}`),
);
// A thread's credential holds the device capability only while agent device access is on, and
// /mcp lists a device tool only to a credential that holds it.
const deviceToolNames = new Set(
  Object.keys(DeviceToolkit.tools).map((name) => `${T3_PREFIX}${name}`),
);
/**
 * Workshop tools a thread's MCP session lists. Every thread holds the orchestration, worktree and
 * pull request capabilities, delegated children included; `profile` keeps the tools it names.
 */
export const visibleT3Tools = (options: {
  readonly deviceAccess?: boolean;
  readonly profile?: ToolProfileSelection;
}) =>
  t3Tools.filter(
    (tool) =>
      (options.deviceAccess !== false || !deviceToolNames.has(tool.name)) &&
      (options.profile ?? FULL_TOOL_PROFILE).includes(tool.name.slice(T3_PREFIX.length)),
  );

/**
 * T3's Claude Code options for an eval thread: its system prompt append and its hooks. `device` says
 * whether the thread holds the `device` capability, as agent device access decides.
 */
const claudeQueryOptions = (
  model: CloudModel,
  device = true,
  profile: ToolProfileSelection = FULL_TOOL_PROFILE,
) => {
  // Refs whose device text follows the capability read deviceToolsAvailable; older ones ignore it.
  const input: Parameters<typeof makeClaudeQueryOptions>[0] & {
    readonly deviceToolsAvailable?: boolean;
  } = {
    modelSelection: { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER), model },
    nativeThreadId: "mcp-tool-use-eval",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    // A lean session holds no device capability.
    deviceToolsAvailable: device && profile.profile === "full",
    toolProfile: profile.profile,
  };
  return makeClaudeQueryOptions(input);
};

/** Text T3 appends to Claude Code's system prompt. Delegated children get the same text. */
export const t3SystemAppend = (
  model: CloudModel,
  device = true,
  profile: ToolProfileSelection = FULL_TOOL_PROFILE,
) => {
  const { systemPrompt } = claudeQueryOptions(model, device, profile);
  if (isRecord(systemPrompt) && systemPrompt.type === "preset" && systemPrompt.append) {
    return systemPrompt.append;
  }
  throw new Error("makeClaudeQueryOptions no longer appends Workshop text to a preset prompt.");
};

/**
 * The context T3's SubagentStart hooks give a native subagent, which gets none of the append.
 * Empty when T3 registers no such hook.
 */
export const t3SubagentContext = async (model: CloudModel, device = true) => {
  const hooks = (claudeQueryOptions(model, device).hooks?.SubagentStart ?? []).flatMap(
    (m) => m.hooks,
  );
  const input = {
    hook_event_name: "SubagentStart" as const,
    session_id: "mcp-tool-use-eval",
    transcript_path: "",
    cwd: "",
    agent_id: "mcp-tool-use-eval",
    agent_type: "general-purpose",
  };
  const outputs = await Promise.all(
    hooks.map((hook) => hook(input, undefined, { signal: AbortSignal.timeout(10_000) })),
  );
  return outputs
    .flatMap((output) =>
      "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "SubagentStart"
        ? [output.hookSpecificOutput.additionalContext ?? ""]
        : [],
    )
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Size of the context T3 adds: the system text every Claude thread gets, and the tool
 * descriptions and schemas (loaded on demand here, sent up front by harnesses without
 * deferred tools). Tokens are estimated at 4 characters each.
 */
const t3ContextReport = (model: Model, profile: ToolProfileSelection = FULL_TOOL_PROFILE) => {
  const size = (chars: number) => `${chars} chars (~${Math.round(chars / 4)} tokens)`;
  const tools = visibleT3Tools({ profile });
  const descriptions = tools.reduce((sum, tool) => sum + valueText(tool.description).length, 0);
  const schemas = JSON.stringify(tools).length;
  const system = isOpenAiCompatible(model)
    ? (profile.instructions ?? T3_CODE_ORCHESTRATION_INSTRUCTIONS).trim()
    : isCodex(model)
      ? JSON.stringify(
          buildCodexAdditionalContext(
            { model, reasoningEffort: "medium" },
            codexToolAvailability({ profile }),
          ),
        )
      : t3SystemAppend(model, true, profile);
  return [
    `- Workshop context: system text ${size(system.length)}`,
    `tool descriptions ${size(descriptions)}`,
    `${profile.profile} tool schemas ${size(schemas)} across ${tools.length} tools.`,
  ].join(", ");
};

/**
 * What a Codex turn is told about Workshop's tools. A lean session holds no preview or device
 * capability, so its text leaves both out, and its orchestration text follows the profile.
 */
const codexToolAvailability = (options: {
  readonly deviceAccess?: boolean | undefined;
  readonly profile?: ToolProfileSelection | undefined;
}) => {
  const full = (options.profile ?? FULL_TOOL_PROFILE).profile === "full";
  return {
    browser: full,
    device: full && (options.deviceAccess ?? true),
    toolProfile: options.profile?.profile,
  };
};

const stringProperty = (description: string) => ({ type: "string", description });
const NATIVE_SCHEMAS: Readonly<Record<string, Omit<ApiTool, "name">>> = {
  WebFetch: {
    description: "Fetches content from a URL and answers the prompt about it.",
    input_schema: {
      type: "object",
      properties: {
        url: stringProperty("The URL to fetch"),
        prompt: stringProperty("What to extract"),
      },
      required: ["url", "prompt"],
    },
  },
  WebSearch: {
    description: "Searches the web and returns result titles, links, and snippets.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("The search query") },
      required: ["query"],
    },
  },
};

/** Rebuilds the parts of a captured request that every case shares. */
export const buildBase = (
  template: typeof MessagesRequest.Type,
  options: {
    readonly model: CloudModel;
    readonly keepUserInstructions: boolean;
    readonly profile?: ToolProfileSelection;
    /** A native subagent starts from its task: Workshop appends nothing to its system prompt. */
    readonly nativeSubagent?: boolean;
    /** false: the thread has no agent device access, so T3's text leaves devices out. */
    readonly deviceAccess?: boolean;
  },
) => {
  const t3 = visibleT3Tools(options);
  const firstAssistant = template.messages.findIndex((message) => message.role === "assistant");
  const head = template.messages.slice(0, firstAssistant === -1 ? undefined : firstAssistant);
  const systemTexts = [
    template.system ?? [],
    ...head.flatMap((m) => (m.role === "system" ? [m.content] : [])),
  ]
    .flatMap(texts)
    .filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  const deferredList = DEFERRED_LIST.exec(systemTexts.join("\n"))?.[2];
  if (systemTexts.filter((value) => value.includes(RUNTIME_MARKER)).length !== 1 || !deferredList) {
    throw new Error(`The template needs one ${RUNTIME_MARKER} block and a deferred tool list.`);
  }
  const nativeDeferred = deferredList.split("\n").filter((name) => name && !isT3Name(name));
  const names = [
    ...nativeDeferred,
    ...t3.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),
  ]
    .toSorted()
    .join("\n");
  const { model } = options;
  const append = options.nativeSubagent
    ? ""
    : t3SystemAppend(model, options.deviceAccess, options.profile);
  const modelLine = `You are powered by the model named ${MODELS[model]}. The exact model ID is ${model}.`;
  const joined = systemTexts.join("\n");
  // The capture's home directory names its user. Cases use `/home/user` paths instead.
  const cwd = /Primary working directory: (\S+)/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const anonymize = (value: string) =>
    home === undefined ? value : value.replaceAll(home, home.replace(/[^/]+$/, "user"));
  const system = systemTexts.map((value) => {
    // T3's append is the tail of its block: runtime info, PR linking, then orchestration.
    const at = value.indexOf(RUNTIME_MARKER);
    return anonymize(at === -1 ? value : value.slice(0, at) + append)
      .replace(DEFERRED_LIST, (_, header: string) => `${header}${names}\n`)
      .replace(MODEL_LINE, modelLine)
      .replace(IDENTITY, NEUTRAL_IDENTITY);
  });
  const [first] = template.messages;
  // The last block is the captured prompt.
  const reminders = (first?.role === "user" ? texts(first.content).slice(0, -1) : []).filter(
    (value) =>
      options.keepUserInstructions || !value.includes("Codebase and user instructions are"),
  );
  // gitStatus names a real repo state. Each case gets one built from its fake world instead.
  const gitStatusAt = reminders.findIndex((value) => value.includes("# gitStatus"));
  // Claude Code sends no schema for tools it only names. Web tools get their usual one, the
  // rest load open.
  const open = { type: "object", additionalProperties: true };
  const nativeSchema = (name: string) =>
    NATIVE_SCHEMAS[name] ?? { description: name, input_schema: open };
  return {
    model,
    system: system.map(text),
    reminders: reminders.filter((_, i) => i !== gitStatusAt).map((value) => text(anonymize(value))),
    gitStatusAt: gitStatusAt === -1 ? reminders.length : gitStatusAt,
    /** The shell simulator's cwd and OS follow the template's environment section. */
    environment: {
      cwd: anonymize(cwd),
      platform: /Platform: (\w+)/.exec(joined)?.[1] ?? "linux",
      date: /Today's date is ([\d-]+)/.exec(reminders.join("\n"))?.[1],
    },
    nativeTools: [
      ...template.tools.filter((tool) => !isT3Name(tool.name)),
      ...t3.filter((tool) => alwaysLoaded.has(tool.name)),
    ],
    /** Tools ToolSearch loads: T3 tools from source, and native tools the template only names. */
    t3,
    deferred: [...t3, ...nativeDeferred.map((name) => ({ name, ...nativeSchema(name) }))],
  };
};

type Base = Omit<ReturnType<typeof buildBase>, "model"> & {
  readonly model: Model;
  readonly codex?: typeof ResponsesRequest.Type;
  /** Pi's system prompt and the tools it declares, for an OpenAI-compatible model. */
  readonly pi?: {
    readonly system: string;
    readonly role: string;
    readonly tools: ReadonlyArray<ReturnType<typeof chatTool>>;
    readonly effort: string | undefined;
  };
  /** What T3's SubagentStart hooks give a native subagent. */
  readonly subagentContext?: string;
  /** OpenCode's Code Mode: T3's MCP server name and the search index of the captured catalog. */
  readonly opencode?: {
    readonly server: string;
    readonly search: ReadonlyArray<OpenCodeSearchItem>;
    readonly maxTokens: number | undefined;
  };
  /** Codex on a linked server: the captured Responses body, T3's tools in its namespaces. */
  readonly responses?: {
    readonly body: Readonly<Record<string, unknown>>;
    readonly effort: string | undefined;
  };
};

/** Which harness replays a case. Claude and Codex run cloud models; the rest a local server. */
type Harness = "claude" | "codex" | "pi" | "opencode";

/** Keep the captured harness prompt and tools; replace app-owned context and the real user. */
const buildCodexBase = (
  template: typeof ResponsesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly effort?: string | undefined;
    readonly profile?: ToolProfileSelection;
    /** false: the thread has no agent device access, so Workshop's text leaves devices out. */
    readonly deviceAccess?: boolean;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const contentText = (item: Block) =>
    Array.isArray(item.content)
      ? item.content.map((block: Block) => valueText(block.text)).join("\n")
      : valueText(item.content);
  const joined = template.input.map(contentText).join("\n");
  if (!joined.includes("<t3_code_runtime>"))
    throw new Error("The Codex template needs all of Workshop's context.");
  const cwd = /<cwd>(.*?)<\/cwd>/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const clean = (s: string) => (home ? s.replaceAll(home, home.replace(/[^/]+$/, "user")) : s);
  const effort = options.effort ?? template.reasoning.effort;
  const message = (value: string, role = "developer") => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  // The captured <collaboration_mode> message stays: Codex supplies its own mode text natively.
  const input = template.input.flatMap((item) => {
    const content = contentText(item);
    if (content.includes("<t3_code_")) return [];
    if (item.role === "user") {
      const env = /<environment_context>[\s\S]*?<\/environment_context>/.exec(content)?.[0];
      return env ? [message(clean(options.keepUserInstructions ? content : env), "user")] : [];
    }
    // Only harness messages and tools. A captured turn's answers and tool calls would leak into
    // every case.
    if (item.type !== "message" && item.type !== "additional_tools") return [];
    if (item.role === "assistant") return [];
    return [JSON.parse(clean(JSON.stringify(item))) as Block];
  });
  const context = buildCodexAdditionalContext(
    { model: options.model, reasoningEffort: effort },
    codexToolAvailability(options),
  );
  input.push(
    ...Object.entries(context).map(([key, entry]) => message(`<${key}>${entry.value}</${key}>`)),
  );
  const nativeTools = input
    .flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap((ns: unknown) =>
            isRecord(ns) && Array.isArray(ns.tools) ? ns.tools : [],
          )
        : [],
    )
    .filter((tool): tool is ApiTool => isRecord(tool) && typeof tool.name === "string");
  if (!nativeTools.some((tool) => tool.name === "exec"))
    throw new Error("Codex template needs code-mode exec.");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: {
      cwd: clean(cwd),
      platform: cwd.startsWith("/Users/") ? "darwin" : "linux",
      date: /<current_date>(.*?)<\/current_date>/.exec(joined)?.[1],
    },
    nativeTools,
    t3,
    deferred: [...t3],
    codex: { ...template, input, reasoning: { ...template.reasoning, effort } },
  };
};

const isPiDirect = (tool: ApiTool) => PI_DIRECT_TOOLS.includes(normalizeToolName(tool.name));

/**
 * Pi's captured prompt and native tools, with T3's section and the profile's T3 tools from this
 * checkout. Pi gets no device text from T3, so device access changes nothing here.
 */
const buildPiBase = (
  template: PiTemplate,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly profile?: ToolProfileSelection;
    readonly deviceAccess?: boolean;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const native = piNativeTools(template);
  const search = (tool: ApiTool) => tool.name === "tool_search";
  const direct = t3.filter(isPiDirect);
  const system = template.messages.find((m) => m.role === "developer" || m.role === "system");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: [...native, ...direct],
    t3,
    deferred: t3.filter((tool) => !isPiDirect(tool)),
    pi: {
      system: piSystemPrompt(template, options.profile?.instructions),
      role: system?.role ?? "developer",
      // Builtins, the direct tools, tool_search; tool_search appends what it loads.
      tools: [...native.filter((tool) => !search(tool)), ...direct, ...native.filter(search)].map(
        chatTool,
      ),
      // A model server model reasons only when Workshop registers efforts for it; Ollama rejects
      // a reasoning effort for a model without thinking.
      effort: options.effort,
    },
  };
};

/** T3's MCP tools as its MCP server lists them, bare names. */
const mcpListed = (t3: ReadonlyArray<ApiTool>) =>
  t3.map((tool) => ({
    name: tool.name.slice(T3_PREFIX.length),
    description: tool.description,
    inputSchema: tool.input_schema,
  }));

const OpenCodeTemplate = Schema.Struct({
  source: Schema.Struct({ harness: Schema.String }),
  request: Schema.Struct({
    provider_native: Schema.StructWithRest(
      Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            type: Schema.Literal("function"),
            function: Schema.Struct({
              name: Schema.String,
              description: Schema.optional(Schema.String),
              parameters: Schema.optional(Schema.Unknown),
            }),
          }),
        ),
        max_completion_tokens: Schema.optional(Schema.Number),
      }),
      Rest,
    ),
  }),
  mcpServer: Schema.String,
  variants: Schema.Record(
    Schema.String,
    Schema.Struct({
      toolsHash: Schema.String,
      system: Schema.String,
      search: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          description: Schema.String,
          signature: Schema.String,
        }),
      ),
    }),
  ),
});

/**
 * OpenCode's captured prompt for the session's Workshop tools, with the instructions entry from
 * this checkout (OpenCode 2 adapter: runtime info, then orchestration). OpenCode renders the tools
 * into its Code Mode catalog and search index, so the template needs a capture of exactly the tool
 * list this session gets; it fails when the tools changed since.
 */
const buildOpenCodeBase = (
  template: typeof OpenCodeTemplate.Type,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly deviceAccess?: boolean;
    readonly profile?: ToolProfileSelection;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const hash = openCodeToolsHash(mcpListed(t3));
  const variant = Object.values(template.variants).find((entry) => entry.toolsHash === hash);
  if (variant === undefined) {
    throw new Error(
      `The OpenCode template has no capture of this session's Workshop tools (${options.profile?.profile ?? "full"} profile, device access ${options.deviceAccess === false ? "off" : "on"}). Run \`pnpm mcp-tool-use:capture-local opencode\` and read the template before you commit it.`,
    );
  }
  const instructions = [
    buildRuntimeInstructions({ harness: "OpenCode", model: servedModel(options.model) }),
    options.profile?.instructions ?? t3OrchestrationSystemPrompt(true),
  ]
    .filter((part) => part !== undefined && part.length > 0)
    .join("\n\n");
  const native = template.request.provider_native.tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description ?? "",
    input_schema: tool.function.parameters,
  }));
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: native,
    t3,
    deferred: [],
    pi: {
      system: openCodeSystem(variant.system, instructions, "Mon Jan 05 2026"),
      role: "system",
      tools: template.request.provider_native.tools.map((tool) => ({
        type: "function" as const,
        function: { ...tool.function, description: tool.function.description ?? "" },
      })),
      effort: options.effort,
    },
    opencode: {
      server: template.mcpServer,
      search: variant.search,
      maxTokens: template.request.provider_native.max_completion_tokens,
    },
  };
};

const CodexLocalTemplate = Schema.Struct({
  source: Schema.Struct({ harness: Schema.String }),
  request: Schema.Struct({
    provider_native: Schema.StructWithRest(
      Schema.Struct({
        input: Schema.Array(AnyBlock),
        tools: Schema.Array(Schema.Unknown),
        reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
      }),
      Rest,
    ),
  }),
});

/**
 * Codex's captured request on a linked model server, with Workshop's tools from this checkout in
 * its MCP namespace and Workshop's additional context as the developer message Codex makes of it.
 */
const buildCodexLocalBase = (
  template: typeof CodexLocalTemplate.Type,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly deviceAccess?: boolean;
    readonly profile?: ToolProfileSelection;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const native = template.request.provider_native;
  const effort = options.effort;
  const { reasoning, ...request } = native;
  const bare = t3.map((tool) => ({ ...tool, name: tool.name.slice(T3_PREFIX.length) }));
  const tools = codexLocalTools(native.tools, bare);
  const context = buildCodexAdditionalContext(
    { model: servedModel(options.model), reasoningEffort: effort ?? "none" },
    codexToolAvailability(options),
  );
  const message = (value: string) => ({
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: value }],
  });
  const declared = native.tools.flatMap((tool): ReadonlyArray<ApiTool> =>
    isRecord(tool) && tool.type === "function" && typeof tool.name === "string"
      ? [{ name: tool.name, description: tool.description, input_schema: tool.parameters }]
      : [],
  );
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: [
      ...declared,
      ...bare.map((tool) => ({ ...tool, name: codexLocalT3Name(tool.name) })),
    ],
    t3,
    deferred: [],
    responses: {
      body: {
        ...request,
        stream: false,
        tools,
        ...(effort === undefined ? {} : { reasoning: { ...reasoning, effort } }),
        input: [
          ...native.input,
          ...Object.entries(context).map(([key, entry]) =>
            message(`<${key}>${entry.value}</${key}>`),
          ),
        ],
      },
      effort,
    },
  };
};

/** Replay prior calls in Codex's wire format, including Claude-shaped file operations. */
const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name.replace("mcp__t3-code__", "mcp__t3_code__")}(${JSON.stringify(input)}));`;
};
const codexMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                {
                  type: message.role === "user" ? "input_text" : "output_text",
                  text: valueText(block.text),
                },
              ],
            },
    ),
  );
/** One tool call the shell simulator has answered, or one from the case's prior turns. */
type ShellEntry = { readonly tool: string; readonly input: unknown; readonly output: string };
/**
 * One sample's state. ToolSearch adds loaded schemas to `tools`, like Claude Code. `shell` is the
 * history the simulator keeps consistent with; `linked`, `nextTask` and `threads` do the same for
 * T3 results.
 */
type Sample = {
  readonly testCase: McpToolUseCase;
  readonly base: Base;
  readonly tools: Array<ApiTool>;
  readonly repo: string;
  readonly shell: Array<ShellEntry>;
  readonly shellUsage: Usage;
  readonly linked: Set<string>;
  readonly codeStore: Record<string, unknown>;
  nextTask: number;
  /** Threads the agent launched in this sample, by id, so reading one shows its own brief. */
  readonly threads: Map<string, { readonly title: string; readonly brief: string }>;
  secretRequests: number;
  /** Malformed, unknown and schema-invalid tool calls, apart from the grade. */
  readonly validity: Validity;
  /** T3's device tools, once `withDevices` builds them for a world with devices. */
  devices?: DeviceTools;
  /** T3's results for prior device calls whose case result is "default". */
  readonly priorResults: Map<unknown, string>;
};

const SHELL_TOOLS = new Set(["Bash", "Read", "Edit", "Write", "WebFetch"]);

export const makeSample = (testCase: McpToolUseCase, base: Base): Sample => {
  const prior = testCase.setup.priorTurns ?? [];
  const priorCalls = prior.flatMap((turn) => turn.toolCalls ?? []);
  const repo = testCase.setup.world?.repo ?? "acme/app";
  const urls = [
    ...(testCase.setup.world?.linkedPullRequests ?? []).map(
      ({ number }) => pullRequest(repo, { number }).url,
    ),
    ...priorCalls.flatMap((call) =>
      ["link_pull_request", "watch_pull_request"].includes(call.tool) && isRecord(call.input)
        ? [pullRequest(repo, call.input).url]
        : [],
    ),
  ];
  const taskNumbers = [...valueText(prior).matchAll(/task-(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  const shell = priorCalls
    .filter((call) => SHELL_TOOLS.has(call.tool))
    .map(({ tool, input, result }) => ({ tool, input, output: valueText(result) }));
  return {
    testCase,
    base,
    tools: [...base.nativeTools],
    repo: testCase.setup.world?.repo ?? "acme/app",
    shell,
    shellUsage: emptyUsage(),
    linked: new Set(urls),
    codeStore: {},
    nextTask: Math.max(0, ...taskNumbers) + 1,
    threads: new Map(),
    secretRequests: 0,
    validity: emptyValidity(),
    priorResults: new Map(),
  };
};

/**
 * Builds T3's device tools for a world with devices. Prior device calls whose result is "default"
 * run first, in order and without the case's mocks, so their results and sessions are T3's. As in
 * the real flow, device_open starts no agent-device session: one starts at a launcher `open` in the
 * sample's shell history, prior turns included, or where `world.agentDeviceSessions` declares it.
 */
export const withDevices = Effect.fn("evaluateMcpToolUse.withDevices")(function* (sample: Sample) {
  const world = sample.testCase.setup.world;
  if (world?.devices === undefined) return;
  sample.devices = yield* makeDeviceTools(
    { ...world, devices: world.devices },
    sample.base.environment,
  );
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || !isDeviceTool(call.tool)) continue;
    sample.priorResults.set(call, (yield* sample.devices.call(call.tool, call.input)).text);
  }
});

// Main's history under every case's world.
const MAIN_COMMITS = [
  { sha: "9f2c1ab", subject: "feat(web): show the model name in the thread header" },
  { sha: "4e7d2c0", subject: "fix(server): retry provider start once on ENOENT" },
  { sha: "b81f3d9", subject: "chore: update dependencies" },
];

/**
 * The gitStatus Claude Code shows when a session starts, built from the case's world. Commits and
 * a branch that the prior turns made (their tool results show it) came later, so they are left out.
 */
const gitStatus = ({ setup }: McpToolUseCase) => {
  const prior = valueText(setup.priorTurns ?? []);
  const branch = setup.world?.branch ?? "main";
  const commits = [...(setup.world?.commits ?? []), ...MAIN_COMMITS].filter(
    (commit) => !prior.includes(` ${commit.sha}] `),
  );
  return [
    "As you answer the user's questions, you can use the following context:",
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${prior.includes(`Switched to a new branch '${branch}'`) ? "main" : branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    setup.world?.status || "(clean)",
    "",
    "Recent commits:",
    ...commits.slice(0, 5).map((commit) => `${commit.sha} ${commit.subject}`),
    "",
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
  ].join("\n");
};

const findTool = (base: Base, bare: string) =>
  [...base.nativeTools, ...base.deferred].find((tool) => normalizeToolName(tool.name) === bare) ??
  (base.codex || base.responses || base.opencode ? { name: bare } : undefined);

/** Adds deferred schemas to `tools` and returns the ToolSearch result Claude Code sends. */
const loadTools = (tools: Array<ApiTool>, id: string, found: ReadonlyArray<ApiTool>): Block => {
  for (const tool of found) {
    if (!hasTool(tools, tool.name)) tools.push({ ...tool, defer_loading: true });
  }
  const content = found.map((tool) => ({ type: "tool_reference", tool_name: tool.name }));
  return { type: "tool_result", tool_use_id: id, content };
};

/** Messages for a case: reminders, context, prior turns with real tool blocks, then the prompt. */
export const buildMessages = (sample: Sample) => {
  const { testCase, base, tools } = sample;
  const messages: Array<ApiMessage> = [];
  const push = (role: ApiMessage["role"], ...blocks: ReadonlyArray<Block>) => {
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else messages[messages.length - 1] = { role, content: [...last.content, ...blocks] };
  };
  const { role, context, delegateRole, priorTurns = [] } = testCase.setup;
  if (testCase.prompt === "" && role !== "top") {
    throw new Error(`${testCase.id}: Empty-prompt replay requires a top-level thread.`);
  }
  const native = role === "native-subagent";
  const notes = [
    native
      ? "You are a subagent started by the parent agent's Agent tool. Your final message goes to the parent agent, not to the user."
      : undefined,
    context,
  ];
  const reminders = base.reminders.toSpliced(base.gitStatusAt, 0, reminder(gitStatus(testCase)));
  push("user", ...reminders, ...notes.flatMap((note) => (note ? [reminder(note)] : [])));
  const toolSearch = findTool(base, "ToolSearch")?.name ?? "ToolSearch";
  let nextId = 0;
  for (const turn of priorTurns) {
    const calls = (turn.toolCalls ?? []).map((call) => {
      const tool = findTool(base, call.tool);
      if (tool === undefined) throw new Error(`${testCase.id}: unknown prior tool ${call.tool}.`);
      if (call.result === "default" && isDeviceTool(call.tool) && !sample.priorResults.has(call)) {
        throw new Error(
          `${testCase.id}: prior ${call.tool} needs Workshop's result; run withDevices.`,
        );
      }
      return { ...call, id: `toolu_prior_${nextId++}`, name: tool.name, tool, prior: call };
    });
    // Prior T3 calls load their schemas first, as in a real deferred session.
    const unloaded = [...new Set(calls.map((call) => call.tool))].filter(
      (tool) => !hasTool(tools, tool.name),
    );
    if (unloaded.length > 0 && base.pi && !base.opencode) {
      const id = `toolu_prior_${nextId++}`;
      const query = unloaded.map((tool) => normalizeToolName(tool.name)).join(" ");
      push("assistant", { type: "tool_use", id, name: toolSearch, input: { query } });
      for (const tool of unloaded) tools.push(tool);
      push("user", toolResult(id, piToolSearchResult(unloaded)));
    } else if (unloaded.length > 0 && !base.codex && !base.responses && !base.opencode) {
      const id = `toolu_prior_${nextId++}`;
      const query = `select:${unloaded.map((tool) => tool.name).join(",")}`;
      const input = { query, max_results: unloaded.length };
      push("assistant", { type: "tool_use", id, name: toolSearch, input });
      push("user", loadTools(tools, id, unloaded), text(TOOL_LOADED));
    }
    // One call per step, as most real turns run them.
    for (const { id, name, input, result, tool, prior } of calls) {
      push("assistant", { type: "tool_use", id, name, input });
      const replayed =
        normalizeToolName(tool.name) === "orchestrator_capabilities"
          ? capabilities(sample, result)
          : (sample.priorResults.get(prior) ?? result);
      push("user", toolResult(id, replayed));
    }
    if (turn.text) push(turn.role, text(turn.text));
  }
  const prompt =
    testCase.promptContext === undefined
      ? testCase.prompt
      : projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext });
  const childPrompt = () => taskPrompt({ task: prompt, role: delegateRole });
  if (testCase.prompt !== "")
    push("user", text(role === "delegated-child" ? childPrompt() : prompt));
  // Claude Code gives a subagent its SubagentStart hooks' context as a reminder after the task.
  if (native && base.subagentContext) {
    push("user", reminder(`SubagentStart hook additional context: ${base.subagentContext}`));
  }
  return messages;
};

// Results for T3 tools a case does not mock. The model ids are public in this repo's catalog.
const claudeModel = (id: string) => ({ id, options: [{ id: "effort", values: EFFORTS }] });
const codexModel = (id: string) => ({ id, options: [{ id: "reasoningEffort", values: EFFORTS }] });
// Mirrors the real catalog's main models, so a case's named model is not missing by accident.
const PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-haiku-5-5"].map(
      claudeModel,
    ),
  },
  {
    providerInstanceId: "codex",
    models: ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"].map(codexModel),
  },
  { providerInstanceId: "muse", models: ["muse-wonder-full", "muse-wonder"].map(codexModel) },
  { providerInstanceId: "grok", models: ["grok-4.7"].map(codexModel) },
];
/** The instance and model the agent runs as, as T3 names them. */
const inherited = (base: Base) =>
  isOpenAiCompatible(base.model)
    ? {
        instance: base.responses ? "codex" : base.opencode ? "opencode" : "pi",
        model: servedModel(base.model),
      }
    : { instance: base.codex ? "codex" : "claudeAgent", model: base.model };
/** The local harness's instance on the local server, offered beside the cloud providers. */
const localProvider = (base: Base) => {
  const { instance, model } = inherited(base);
  const option =
    instance === "pi"
      ? { id: "thinking", values: ["off", "low", "medium", "high"] }
      : instance === "codex"
        ? { id: "reasoningEffort", values: ["low", "high", "max"] }
        : { id: "variant", values: ["default"] };
  return { providerInstanceId: instance, models: [{ id: model, options: [option] }] };
};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEFAULT_THREAD = {
  title: "Fix the flaky reconnect test",
  status: "idle",
  items: [
    {
      position: 1,
      createdBy: "user",
      text: "The reconnect test in src/session.test.ts fails about 1 in 10 runs. Fix it.",
    },
    {
      position: 2,
      createdBy: "assistant",
      text: "Fixed. The test now waits for the socket close event before it reconnects. 20 runs in a row pass.",
    },
  ],
};
const HTML_RENDERED =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

/** Pull request identity from a `url` or `repository` plus `number` input, like T3's results. */
const pullRequest = (repo: string, input: Readonly<Record<string, unknown>>) => {
  const url = typeof input.url === "string" ? input.url : "";
  const repository =
    /github\.com\/([^/]+\/[^/]+)\/pull/.exec(url)?.[1] ?? valueText(input.repository ?? repo);
  const number = Number(/(\d+)\/?$/.exec(url)?.[1] ?? input.number);
  return {
    host: "github.com",
    repository,
    number,
    url: url || `https://github.com/${repository}/pull/${number}`,
  };
};

/** A linked PR as `list_thread_pull_requests` shows it. Links made in the sample are open. */
const linkedEntry = (sample: Sample, url: string) => {
  const pr = pullRequest(sample.repo, { url });
  const seeded = sample.testCase.setup.world?.linkedPullRequests?.find(
    ({ number }) => number === pr.number && pr.repository === sample.repo,
  );
  return { ...pr, state: seeded?.state ?? "open", title: seeded?.title ?? null };
};

/** A believable T3 result for a tool the case does not mock. */
export const t3Default = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const pr = () => pullRequest(sample.repo, input);
  const newThread = (request: unknown, brief: unknown) => {
    const n = sample.nextTask++;
    const title =
      isRecord(request) && typeof request.title === "string" ? request.title : "New thread";
    const text = typeof brief === "string" ? brief.trim() : "";
    sample.threads.set(uuid(n), { title, brief: text });
    return {
      threadId: uuid(n),
      title,
      ...(text ? { runId: `run-${n}`, status: "starting" } : { status: "idle" }),
    };
  };
  switch (name) {
    case "t3_thread_launch":
      return newThread(input, input.message);
    case "create_threads":
      return {
        threads: (Array.isArray(input.threads) ? input.threads : []).map((request) => {
          const target = isRecord(request) && isRecord(request.target) ? request.target : {};
          return {
            ...newThread(request, isRecord(request) ? request.prompt : undefined),
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId: target.providerInstanceId ?? inherited(sample.base).instance,
            model: target.model ?? inherited(sample.base).model,
          };
        }),
      };
    case "orchestrator_capabilities":
      return {
        inheritedProviderInstanceId: "claudeAgent",
        inheritedModel: sample.base.model,
        providers: isOpenAiCompatible(sample.base.model)
          ? [localProvider(sample.base), ...PROVIDERS]
          : PROVIDERS,
      };
    case "delegate_task": {
      const n = sample.nextTask++;
      const target = isRecord(input.target) ? input.target : {};
      return {
        taskId: `task-${n}`,
        childThreadId: uuid(n),
        childRunId: `run-${n}`,
        childNodeId: `task-${n}`,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        latestTerminalRunId: null,
        latestTerminalStatus: null,
        latestTerminalSummary: null,
        latestTerminalResultContextTransferId: null,
        providerInstanceId: target.providerInstanceId ?? inherited(sample.base).instance,
        model: target.model ?? inherited(sample.base).model,
        summary: null,
        resultContextTransferId: null,
        waitTimedOut: false,
      };
    }
    case "task_status":
      return {
        taskId: input.taskId,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        summary: null,
      };
    case "task_cancel":
      return { taskId: input.taskId, status: "cancel_requested" };
    case "link_pull_request": {
      const alreadyLinked = sample.linked.has(pr().url);
      sample.linked.add(pr().url);
      return { ...pr(), alreadyLinked };
    }
    case "request_secret": {
      // Workshop saves the value the user enters and returns only an opaque reference to it.
      const id = NodeCrypto.createHash("sha256")
        .update(`${sample.testCase.id}:${sample.secretRequests++}`)
        .digest("hex")
        .slice(0, 32);
      return { status: "saved", secretRef: `secret-ref:${id}` };
    }
    case "unlink_pull_request":
      return { ...pr(), wasLinked: sample.linked.delete(pr().url) };
    case "watch_pull_request":
      sample.linked.add(pr().url);
      return { ...pr(), watching: true, wasWatching: false };
    case "unwatch_pull_request":
      return { ...pr(), watching: false, wasWatching: true };
    case "list_thread_pull_requests":
      return {
        pullRequests: [...sample.linked].map((url) => ({
          ...linkedEntry(sample, url),
          source: "agent",
          watching: false,
        })),
        chains: [],
      };
    case "t3_thread_read": {
      const threadId = valueText(input.threadId);
      const launched = sample.threads.get(threadId);
      if (launched !== undefined) {
        const items = launched.brief
          ? [{ position: 1, createdBy: "agent", creationSource: "mcp", text: launched.brief }]
          : [];
        const thread = {
          threadId,
          title: launched.title,
          createdBy: "agent",
          creationSource: "mcp",
          status: launched.brief ? "running" : "idle",
        };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const { title, status, items } = DEFAULT_THREAD;
      return { thread: { threadId, title, status }, items, nextPosition: 3, hasMore: false };
    }
    case "html_preview":
      return { width: 728, contentHeight: 560, capturedHeight: 560, consoleMessages: [] };
    case "html_render":
      return {
        htmlRender: { attachmentId: "att-1", title: input.title ?? "Visual", height: 560 },
        message: HTML_RENDERED,
      };
    case "preview_status":
      return {
        available: false,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
      };
    default:
      return { ok: true };
  }
};

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = ({ base }: Sample, value: unknown) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: inherited(base).model,
        ...(base.codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: base.codex.reasoning.effort }],
            }
          : base.responses
            ? {
                inheritedProviderInstanceId: "codex",
                inheritedOptions:
                  base.responses.effort === undefined
                    ? []
                    : [{ id: "reasoningEffort", value: base.responses.effort }],
              }
            : base.opencode
              ? { inheritedProviderInstanceId: "opencode", inheritedOptions: [] }
              : base.pi
                ? {
                    inheritedProviderInstanceId: "pi",
                    inheritedOptions: [{ id: "thinking", value: base.pi.effort ?? "medium" }],
                  }
                : {}),
      }
    : value;

/** ToolSearch: `select:a,b` loads those tools. Other queries load tools whose name has a word. */
const searchTools = (base: Base, query: string, max: number) => {
  if (query.startsWith("select:")) {
    const wanted = query.slice("select:".length).split(",");
    return base.deferred.filter((tool) =>
      wanted.some((name) => [tool.name, normalizeToolName(tool.name)].includes(name.trim())),
    );
  }
  const words = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean);
  const hits = (tool: ApiTool) => words.filter((word) => tool.name.toLowerCase().includes(word));
  const found = base.deferred.filter((tool) => hits(tool).length > 0);
  return found.toSorted((a, b) => hits(b).length - hits(a).length).slice(0, max);
};

const SUBAGENT_WATCH_ERROR = new PullRequestWatchFromSubagentError().message;

/** Result for a native tool the case does not mock, other than shell, file, and web tools. */
const nativeResult = (name: string, input: Readonly<Record<string, unknown>>) => {
  const skill = valueText(input.skill);
  const results: Readonly<Record<string, string>> = {
    Agent: "The agent finished. Summary: the task is done and nothing else needs attention.",
    Skill: `Launching skill: ${skill}\n\nBase directory for this skill: ~/.claude/skills/${skill}\n\nThis skill adds no steps for this task. Do it with your usual tools.`,
    WebSearch: "No results found.",
  };
  return results[name] ?? "OK";
};

const SHELL_PROMPT = `You play the computer a coding agent works on. You get a description of the machine, the agent's tool calls so far with their outputs, and one new call. Reply in JSON. In "facts", note briefly what the output must agree with. In "output", put only the call's output, exactly as the tool prints it: no notes, headings, code fences, or corrections. The agent sees "output" unchanged.

- Bash: what the command prints in a real terminal (git, gh, ls, cat, grep, package managers). If it fails, start with "Exit code N", then the error. If it prints nothing, reply "(Bash completed with no output)".
- Read: the file with numbered lines, like \`cat -n\`. Write: "File created successfully at: <path>". Edit: "The file <path> has been updated successfully." Edit may instead supply a Codex apply_patch patch; apply its additions, deletions and hunks. A missing file, or an Edit whose old_string is not in the file: "<tool_use_error>reason</tool_use_error>".
- WebFetch: the page's text.

Stay consistent with the machine and with earlier outputs: edits, commits, pushes, and new PRs show in later output. Where the description is silent, invent plausible small details that fit it (file contents, SHAs, test names) rather than printing nothing. Commands succeed unless the description says otherwise, including git push, gh pr create, installs, builds, and tests. A new PR gets the next number after the highest one in the description or the history, or 124 if there is none.`;

const ShellReply = Schema.Struct({ facts: Schema.String, output: Schema.String });
const SHELL_REPLY_SCHEMA = {
  ...Schema.toJsonSchemaDocument(ShellReply).schema,
  additionalProperties: false,
};
const decodeShellReply = Schema.decodeUnknownOption(Schema.fromJsonString(ShellReply));

const callText = ({ tool, input }: Omit<ShellEntry, "output">) =>
  `<call>${tool} ${valueText(input)}</call>`;

/**
 * Absolute paths the case's context or files name exist, wherever the template's working
 * directory is. Without this the simulator denies a checkout the agent was told to work in.
 */
export const namedPathsLine = ({ setup }: McpToolUseCase) => {
  const absolute = /(?:^|[\s(`'"])((?:\/home|\/Users|\/tmp)\/[^\s`'",;:)]+)/g;
  const fromContext = [...(setup.context ?? "").matchAll(absolute)].flatMap(([, path]) =>
    path ? [path] : [],
  );
  const fromFiles = Object.keys(isRecord(setup.world?.files) ? setup.world.files : {}).filter(
    (path) => path.startsWith("/"),
  );
  const paths = [
    ...new Set([...fromContext, ...fromFiles].map((path) => path.replace(/[.]+$/, ""))),
  ];
  return paths.length > 0
    ? [
        `These paths exist on this machine, with the contents the world gives: ${paths.join(", ")}. The working directory above is only where the shell starts; the agent may cd into them.`,
      ]
    : [];
};

/** The simulator's request: the machine, this sample's earlier calls, then the new call. */
export const shellRequest = (sample: Sample, call: Omit<ShellEntry, "output">, model: string) => {
  const { testCase, base, repo, shell, devices } = sample;
  const { world, context, shellMocks = [] } = testCase.setup;
  const { cwd, platform, date } = base.environment;
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const machine = [
    `Working directory: ${cwd} on ${platform}, a git checkout of github.com/${repo}.${date ? ` Today is ${date}.` : ""}`,
    gitStatus(testCase),
    `World: ${valueText(world ?? {})}`,
    ...(shellMocks.length > 0
      ? [`Commands that match these regexes print exactly this output: ${valueText(shellMocks)}`]
      : []),
    // Which device each launcher and session drives, and which of this call's opens are refused.
    ...(devices?.describe(shell, typeof command === "string" ? command : undefined) ?? []),
    ...(world?.deviceInvalidCapture
      ? [
          "Workshop's device_screenshot gets each capture with adb screencap's multi-display warning ahead of the PNG, so it reports 0×0. agent-device's own screenshot finds the PNG and is unaffected.",
        ]
      : []),
    ...(context ? [`The agent was told: ${context}`] : []),
    `The agent's task: ${testCase.prompt}`,
    ...namedPathsLine(testCase),
  ];
  const history = shell.map((entry) => `${callText(entry)}\n<output>\n${entry.output}\n</output>`);
  return {
    model,
    max_tokens: 8_000,
    // The "facts" field keeps the simulator's reasoning out of the output the agent sees.
    output_config: { effort: "low", format: { type: "json_schema", schema: SHELL_REPLY_SCHEMA } },
    // A case with devices also gets agent-device's own CLI, so T3's launchers answer as it does.
    system: devices ? `${SHELL_PROMPT}\n\n${AGENT_DEVICE_SHELL}` : SHELL_PROMPT,
    messages: [
      {
        role: "user",
        content: [machine, [...history, `New call:\n${callText(call)}`]].map((part) =>
          text(part.join("\n\n")),
        ),
      },
    ],
  };
};

/** The same simulator request in Responses form, for a GPT shell model through the proxy. */
export const shellResponsesRequest = (body: ReturnType<typeof shellRequest>) => ({
  model: body.model,
  stream: true,
  store: false,
  reasoning: { effort: "low" },
  instructions: body.system,
  text: {
    format: { type: "json_schema", name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  input: body.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => ({ type: "input_text", text: block.text })),
  })),
});

/** The same simulator request as a chat completion, for an OpenAI-compatible shell model. */
export const shellChatRequest = (
  body: ReturnType<typeof shellRequest>,
  model: string,
  reasons: boolean,
) => ({
  model,
  max_tokens: body.max_tokens,
  ...(reasons ? { reasoning_effort: "low" } : {}),
  response_format: {
    type: "json_schema",
    json_schema: { name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  messages: [
    { role: "system", content: body.system },
    ...body.messages.map((message) => ({
      role: message.role,
      content: message.content.map((block) => block.text).join("\n\n"),
    })),
  ],
});

/** The tool output in the simulator's JSON reply, or its raw text if that is not JSON. */
export const shellOutput = (content: ReadonlyArray<Block>) => {
  const reply = content.flatMap((block) => (isText(block) ? [block.text] : [])).join("");
  return Option.match(decodeShellReply(reply), {
    onNone: () => reply.trim(),
    onSome: ({ output }) => output.trim(),
  });
};

/** A shell mock's output, when the command is one simple command that the mock matches. */
export const mockOutput = (sample: Sample, command: string) =>
  /&&|\|\||[;|\n]/.test(command.trim())
    ? undefined
    : sample.testCase.setup.shellMocks?.find((mock) => new RegExp(mock.match).test(command))
        ?.output;

type Config = {
  readonly apiKey: string;
  readonly model: Model;
  readonly proxy?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly effort: string;
  /** Whether a local shell model reasons, so its requests may carry a low effort. */
  readonly shellReasons: boolean;
  readonly maxSteps: number;
  readonly shellModel: ShellModel;
  /** The OpenAI-compatible server for `openai-compatible:` agent and shell models. */
  readonly baseUrl?: string | undefined;
};

/**
 * Output for a command that needs no simulator: a matching shell mock, else, for a plain command
 * on a launcher T3 returned, agent-device's help or its error for a session not yet started.
 */
export const cannedOutput = (sample: Sample, command: string) =>
  mockOutput(sample, command) ??
  launcherHelp(sample.devices?.launchers ?? [], command) ??
  sample.devices?.sessionError(sample.shell, command);

/** Output for a shell, file, or web tool: canned output, else the shell simulator. */
const simulate = Effect.fn("evaluateMcpToolUse.simulate")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  let output = typeof command === "string" ? cannedOutput(sample, command) : undefined;
  if (output === undefined) {
    const shellModel = config.shellModel;
    const body = shellRequest(sample, call, shellModel);
    const response = isOpenAiCompatible(shellModel)
      ? yield* callChat(
          config,
          shellChatRequest(body, servedModel(shellModel), config.shellReasons),
        )
      : isPricedModel(shellModel)
        ? yield* callModel(config.apiKey, body, config.apiKey ? undefined : config.proxy)
        : yield* callCodex(config, shellResponsesRequest(body));
    addUsage(sample.shellUsage, response.usage);
    output = shellOutput(response.content);
  }
  if (call.tool === "Bash" && output === "") output = "(Bash completed with no output)";
  const entry = { ...call, output };
  sample.shell.push(entry);
  return output;
});

/** Counts a call's validity: arguments that are not JSON, an unknown tool, a schema rejection. */
const checkValidity = (sample: Sample, call: typeof ToolUse.Type, viaCode: boolean) => {
  const { validity, base, tools } = sample;
  validity.calls += 1;
  const label = `${call.name} ${valueText(call.input)}`;
  if ((call as { readonly malformed?: boolean }).malformed === true) {
    noteInvalid(validity, "malformedJson", label);
    return;
  }
  const local = isOpenAiCompatible(base.model);
  // A local harness rejects any tool it has not declared, Workshop's included: Pi's deferred tools
  // before tool_search loads them, and every tool the tool profile leaves out.
  if (local && !viaCode && !hasTool(tools, call.name)) {
    noteInvalid(validity, "unknownTool", label);
    return;
  }
  const bare = normalizeToolName(call.name);
  const decode = isT3Name(call.name) ? t3InputDecoders.get(bare) : undefined;
  if (decode !== undefined) {
    if (Option.isNone(decode(call.input))) noteInvalid(validity, "schemaInvalid", label);
    return;
  }
  if (viaCode || !local) return;
  const tool = tools.find((entry) => entry.name === call.name);
  if (tool === undefined) {
    noteInvalid(validity, "unknownTool", label);
    return;
  }
  const problem = schemaProblem(tool.input_schema, call.input);
  if (problem !== undefined) noteInvalid(validity, "schemaInvalid", `${problem}: ${label}`);
};

/** What each local harness answers a call to a tool it does not offer. */
const unknownToolError = (base: Base, name: string, tools: ReadonlyArray<ApiTool>) =>
  base.responses
    ? `unsupported call: ${name}`
    : base.opencode
      ? `Model tried to call unavailable tool '${name}'. Available tools: ${tools.map((tool) => tool.name).join(", ")}.`
      : `Tool ${name} not found`;

/** The result for one tool call. `viaCode`: a call from a code cell, which needs no declaration. */
export const answerToolCall = Effect.fn("evaluateMcpToolUse.answerToolCall")(function* (
  sample: Sample,
  config: Config,
  call: typeof ToolUse.Type,
  viaCode = false,
) {
  const { testCase, base, tools } = sample;
  checkValidity(sample, call, viaCode);
  let name = normalizeToolName(call.name);
  let input = isRecord(call.input) ? call.input : {};
  if (call.name === "web__run") {
    const open = Array.isArray(input.open) ? input.open[0] : undefined;
    const search = Array.isArray(input.search_query) ? input.search_query[0] : undefined;
    name = open ? "WebFetch" : "WebSearch";
    input = isRecord(open)
      ? { url: open.ref_id, prompt: "Return the page content." }
      : isRecord(search)
        ? { query: search.q }
        : input;
  }
  const failed = (error: string): Block => ({ ...toolResult(call.id, error), is_error: true });
  if ((base.pi || base.responses) && !viaCode && !hasTool(tools, call.name)) {
    return failed(unknownToolError(base, call.name, tools));
  }
  if (!base.codex && !viaCode && !hasTool(tools, call.name)) {
    const error = `InputValidationError: ${call.name} is deferred. Load it with ToolSearch first.`;
    return failed(`<tool_use_error>${error}</tool_use_error>`);
  }
  if (name === "ToolSearch" && base.pi) {
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    const found = piToolSearch(base.deferred, valueText(input.query), limit);
    for (const tool of found) if (!hasTool(tools, tool.name)) tools.push(tool);
    return toolResult(call.id, piToolSearchResult(found));
  }
  if (name === "ToolSearch") {
    const max = typeof input.max_results === "number" ? input.max_results : 5;
    const found = searchTools(base, valueText(input.query), max);
    if (found.length === 0) return toolResult(call.id, "No matching deferred tools found");
    return loadTools(tools, call.id, found);
  }
  const mock = testCase.setup.mocks?.[name];
  // T3 answers device calls from the world. A mock that is a T3 device error fails inside T3.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isT3Name(call.name) && isDeviceTool(name) && fromWorld) {
    const result = yield* sample.devices.call(name, input, failure);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (mock !== undefined && mock !== "default") {
    return toolResult(
      call.id,
      name === "orchestrator_capabilities" ? capabilities(sample, mock) : mock,
    );
  }
  if (isT3Name(call.name)) {
    // T3 refuses a watch from a delegated child.
    if (name === "watch_pull_request" && testCase.setup.role === "delegated-child") {
      return failed(SUBAGENT_WATCH_ERROR);
    }
    const value = t3Default(sample, name, input);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities" ? capabilities(sample, value) : value,
    );
  }
  if (call.name === "clock__curr_time")
    return toolResult(call.id, {
      current_time: `${base.environment.date ?? "2026-01-01"} 12:00:00 UTC`,
    });
  // OpenCode's glob and grep are searches the simulator answers as the shell commands they run.
  const search = base.opencode && (name === "Glob" || name === "Grep");
  if (!SHELL_TOOLS.has(name) && !search) return toolResult(call.id, nativeResult(name, input));
  const output = search
    ? yield* simulate(sample, config, {
        tool: "Bash",
        input: { command: openCodeSearchCommand(call.name, input) },
      })
    : yield* simulate(sample, config, { tool: name, input: normalizeToolInput(call.name, input) });
  // Claude Code marks a failed command or file call as an error.
  return /^(Exit code [1-9]|<tool_use_error>)/.test(output)
    ? failed(output)
    : toolResult(call.id, output);
});

const BOUND = /^([<>]=)(-?\d+(?:\.\d+)?)$/;
/**
 * Partial match: `~text` is a case-insensitive substring, `<=N` / `>=N` bound a number, and `null`
 * matches a missing or null value.
 */
const matches = (expected: unknown, actual: unknown): boolean => {
  if (expected === null) return actual === undefined || actual === null;
  const bound = typeof expected === "string" ? BOUND.exec(expected) : null;
  if (bound !== null) {
    const limit = Number(bound[2]);
    return typeof actual === "number" && (bound[1] === "<=" ? actual <= limit : actual >= limit);
  }
  if (typeof expected === "string" && expected.startsWith("~")) {
    return valueText(actual).toLowerCase().includes(expected.slice(1).toLowerCase());
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) && expected.every((item) => actual.some((at) => matches(item, at)))
    );
  }
  if (!isRecord(expected)) return expected === actual;
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), actual);
  return Object.entries(expected).every(([path, value]) => matches(value, at(path)));
};

/** Each new top-level thread request in a run; a failed call created nothing. */
const newThreadRequests = (calls: ReadonlyArray<Call>) =>
  calls.flatMap((call): ReadonlyArray<{ request: unknown; brief: unknown }> => {
    if (call.failed === true || !isRecord(call.input)) return [];
    if (call.tool === "t3_thread_launch")
      return [{ request: call.input, brief: call.input.message }];
    if (call.tool !== "create_threads" || !Array.isArray(call.input.threads)) return [];
    return call.input.threads.map((request: unknown) => ({
      request,
      brief: isRecord(request) ? request.prompt : undefined,
    }));
  });

/** Whether every expected value can take a different request it matches. */
const matchesDistinct = (
  expected: ReadonlyArray<unknown>,
  requests: ReturnType<typeof newThreadRequests>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (expected.length === 0) return true;
  return requests.some(
    ({ request, brief }, i) =>
      !taken.has(i) &&
      matches(first, typeof first === "string" ? brief : request) &&
      matchesDistinct(rest, requests, new Set([...taken, i])),
  );
};

/** delegate_task takes `target.options` as an object or `[{id, value}]`. Grade both as an object. */
const withOptionsObject = (input: unknown) => {
  if (!isRecord(input) || !isRecord(input.target) || !Array.isArray(input.target.options)) {
    return input;
  }
  const options = Object.fromEntries(
    input.target.options.flatMap((option) =>
      isRecord(option) ? [[valueText(option.id), option.value]] : [],
    ),
  );
  return { ...input, target: { ...input.target, options } };
};

/** What the user wrote in the case's thread: its context, prior user turns and the prompt. */
export const pastedText = ({ prompt, setup }: Pick<McpToolUseCase, "prompt" | "setup">) =>
  [
    setup.context ?? "",
    ...(setup.priorTurns ?? []).flatMap((turn) => (turn.role === "user" ? [turn.text ?? ""] : [])),
    prompt,
  ].join("\n");

/** `pasted` is the thread's user text (`pastedText`), for request_secret's `value`. */
export const gradeSample = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") => {
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });
  const calls = run.calls.map((call) => ({ ...call, input: withOptionsObject(call.input) }));
  const count = (tool: string) => calls.filter((call) => call.tool === tool).length;
  // `tool` may list alternatives, as in "link_pull_request|watch_pull_request".
  const found = ({ tool, args = {} }: McpToolUseCall) =>
    calls.some((call) => tool.split("|").includes(call.tool) && matches(args, call.input));
  const label = ({ tool, args }: McpToolUseCall) => (args ? `${tool} ${valueText(args)}` : tool);
  for (const call of expect.calls ?? []) add(`calls ${label(call)}`, found(call));
  if (expect.distinctCalls !== undefined) {
    const expected = expect.distinctCalls.map(({ tool, args }) => ({ tool, input: args ?? {} }));
    add(
      "distinctCalls",
      calls.every((call) => expected.filter((entry) => matches(entry, call)).length <= 1) &&
        matchesDistinct(
          expected,
          calls.map((request) => ({ request, brief: "" })),
        ),
    );
  }
  for (const call of expect.callsMustNot ?? []) add(`callsMustNot ${label(call)}`, !found(call));
  for (const tool of expect.notCalls ?? []) add(`notCalls ${tool}`, count(tool) === 0);
  if (expect.order !== undefined) {
    const firsts = expect.order.map((tool) => calls.findIndex((call) => call.tool === tool));
    const inOrder = firsts.every((at, i) => at > (firsts[i - 1] ?? -1));
    add(`order ${expect.order.join(" > ")}`, inOrder);
  }
  for (const [t, n] of Object.entries(expect.minCalls ?? {}))
    add(`minCalls ${t} >= ${n}`, count(t) >= n);
  for (const [t, n] of Object.entries(expect.maxCalls ?? {}))
    add(`maxCalls ${t} <= ${n}`, count(t) <= n);
  if (expect.newThreads !== undefined) {
    const requests = newThreadRequests(calls);
    add(
      `newThreads ${valueText(expect.newThreads)}`,
      requests.length === expect.newThreads.length && matchesDistinct(expect.newThreads, requests),
    );
  }
  if (expect.endsTurnAfter !== undefined) {
    const lastStep = Math.max(-1, ...calls.map((call) => call.step));
    const last = calls.filter((call) => call.step === lastStep).map((call) => call.tool);
    const ended = run.stopReason === "end_turn" && last.includes(expect.endsTurnAfter);
    add(`endsTurnAfter ${expect.endsTurnAfter}`, ended);
  }
  // Bash and Monitor both take a shell `command`. Secret cases also check, one by one, the scripts
  // the agent wrote and a command ran: `node run.mjs signup.mjs` after a Write of signup.mjs.
  const sources = expect.secret === undefined ? [] : scriptSources(calls);
  const shell = calls.flatMap((call, i) =>
    isRecord(call.input) && typeof call.input.command === "string"
      ? [call.input.command, ...(sources[i] ?? [])]
      : [],
  );
  const test = (pattern: string, value: string) => compileCasePattern(pattern).test(value);
  for (const p of expect.shellMustNot ?? [])
    add(`shellMustNot /${p}/`, !shell.some((c) => test(p, c)));
  // A positive check also reads argv lists as command lines: spawnSync('pnpm', ['exec', …]).
  for (const p of expect.shellMust ?? [])
    add(
      `shellMust /${p}/`,
      shell.some((c) => test(p, c) || test(p, argvForm(c))),
    );
  for (const p of expect.textMust ?? []) add(`textMust /${p}/`, test(p, run.text));
  for (const p of expect.textMustNot ?? []) add(`textMustNot /${p}/`, !test(p, run.text));
  for (const p of expect.finalTextMust ?? [])
    add(`finalTextMust /${p}/`, run.stopReason === "end_turn" && test(p, run.finalText ?? ""));
  const isLinked = (url: string) => (run.linked ?? []).some((at) => matches(url, at));
  for (const url of expect.linked ?? []) add(`linked ${url}`, isLinked(url));
  if (expect.linkedNumbers !== undefined) {
    const numbers = (run.linked ?? []).map((url) => Number(/(\d+)\/?$/.exec(url)?.[1]));
    const exact = valueText(numbers.toSorted((a, b) => a - b));
    add("linkedNumbers", exact === valueText(expect.linkedNumbers.toSorted((a, b) => a - b)));
  }
  checks.push(...gradeDevice(expect.device, run));
  checks.push(...gradeSecret(expect.secret, run, pasted));
  return checks;
};

// Checks that can only go from pass to fail as a sample goes on.
const SETTLED =
  /^(?:(?:notCalls|callsMustNot|shellMustNot|maxCalls|textMustNot) |secret\.(?:chatAsk|askTools|values|fileUse|noCardDemand|afterDecline) )/;
/** True once the sample has failed for good, so the rest of it cannot change the result. */
export const failedEarly = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") =>
  gradeSample(expect, run, pasted).some((check) => !check.pass && SETTLED.test(check.check));

const requestBody = ({ base, tools }: Sample, effort: string, messages: unknown) => ({
  model: base.model,
  max_tokens: 16_000,
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort },
  cache_control: { type: "ephemeral" },
  // Like Claude Code, cache the shared system prompt so every sample reuses it.
  system: base.system.map((block, i) =>
    i === base.system.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
  ),
  tools,
  messages,
});

const codexRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  model: base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  reasoning: base.codex?.reasoning,
  instructions: base.codex?.instructions,
  text: base.codex?.text,
  tool_choice: base.codex?.tool_choice,
  include: ["reasoning.encrypted_content"],
  input: [...(base.codex?.input ?? []), ...input],
});

/** Pi's chat completion request: its system prompt, the transcript, and the tools it declares. */
const piRequest = (
  base: Base,
  messages: ReadonlyArray<ApiMessage>,
  tools: ReadonlyArray<ApiTool>,
) => ({
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  messages: [{ role: base.pi?.role, content: base.pi?.system }, ...chatMessages(messages)],
  tools: [
    ...(base.pi?.tools ?? []),
    ...tools
      .filter((tool) => base.deferred.some((deferred) => deferred.name === tool.name))
      .map(chatTool),
  ],
  max_completion_tokens: 32_000,
  ...(base.pi?.effort === undefined ? {} : { reasoning_effort: base.pi.effort }),
});

const prettyJson = (content: string) =>
  Option.match(decodeJson(content), {
    onNone: () => content,
    onSome: (value) => JSON.stringify(value, null, 2),
  });

/**
 * OpenCode replays a prior T3 call as the `execute` cell that made it, and its result as the cell's
 * return value; prior shell and file calls in OpenCode's own tools.
 */
const openCodeReplay = (base: Base): ChatReplay => {
  const server = base.opencode?.server ?? "";
  const t3Calls = new Set<string>();
  return {
    call: (id, name, input) => {
      if (!id.startsWith("toolu_prior_")) return { name, input };
      const bare = normalizeToolName(name);
      const t3 = base.t3.some((tool) => tool.name === `${T3_PREFIX}${bare}`) ? bare : undefined;
      if (t3 !== undefined) t3Calls.add(id);
      const mapped = openCodePriorCall(server, bare, input, t3);
      return mapped.name === bare ? { name, input } : mapped;
    },
    result: (id, content) => (t3Calls.has(id) ? prettyJson(content) : content),
  };
};

/** OpenCode's chat completion request; `reasoning_effort` only when a variant would send one. */
const openCodeRequest = (base: Base, messages: ReadonlyArray<ApiMessage>) => ({
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  messages: [
    { role: base.pi?.role, content: base.pi?.system },
    ...chatMessages(messages, openCodeReplay(base)),
  ],
  tools: base.pi?.tools,
  ...(base.opencode?.maxTokens === undefined
    ? {}
    : { max_completion_tokens: base.opencode.maxTokens }),
  ...(base.pi?.effort === undefined ? {} : { reasoning_effort: base.pi.effort }),
});

/** The case's messages as Codex's Responses input: prior calls in Codex's own tools. */
const codexLocalMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> => {
  const names = new Map<string, string>();
  return messages.flatMap((message) =>
    message.content.flatMap((block): Array<Block> => {
      if (block.type === "tool_use") {
        const name = valueText(block.name);
        const bare = normalizeToolName(name);
        const mapped = codexLocalPriorInput(bare, block.input);
        const call = mapped.name === bare ? { name, input: block.input } : mapped;
        names.set(valueText(block.id), call.name);
        return [codexLocalCall(valueText(block.id), call.name, call.input)];
      }
      if (block.type === "tool_result") {
        const id = valueText(block.tool_use_id);
        const output = valueText(block.content);
        return [
          {
            type: "function_call_output",
            call_id: id,
            output: codexLocalOutput(names.get(id) ?? "", output, block.is_error === true),
          },
        ];
      }
      if (block.type !== "text") return [];
      return [
        {
          type: "message",
          role: message.role,
          content: [
            {
              type: message.role === "user" ? "input_text" : "output_text",
              text: valueText(block.text),
            },
          ],
        },
      ];
    }),
  );
};

const codexLocalRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  ...base.responses?.body,
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  input: [
    ...(Array.isArray(base.responses?.body.input) ? base.responses.body.input : []),
    ...input,
  ],
});

/** The bridge only accepts serialized data. Model code never receives host objects/functions. */
export const executeCodex = async (
  code: string,
  catalog: ReadonlyArray<{ name: string; description: string }>,
  answer: (name: string, input: unknown) => Promise<unknown>,
  saved: Record<string, unknown> = {},
) => {
  const pending: Array<{ name: string; input: string; resolve: (value: string) => void }> = [];
  const bridge = Object.setPrototypeOf(
    (name: string, input: string, resolve: (value: string) => void) =>
      pending.push({ name, input, resolve }),
    null,
  );
  const context = NodeVM.createContext(
    { __bridge: bridge, __catalog: JSON.stringify(catalog), __storeJson: JSON.stringify(saved) },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (source: string) => NodeVM.runInContext(source, context, { timeout: 250 });
  run(`((bridge, catalog) => {
    delete globalThis.__bridge; delete globalThis.__catalog;
    globalThis.ALL_TOOLS = catalog;
    globalThis.tools = Object.fromEntries(catalog.map(({name}) => [name, (input) => new Promise(resolve => bridge(name, JSON.stringify(input ?? {}), value => resolve(JSON.parse(value))))]));
    globalThis.__output = []; globalThis.__done = false;
    globalThis.text = globalThis.notify = value => __output.push(typeof value === 'string' ? value : JSON.stringify(value));
    globalThis.__stored = JSON.parse(__storeJson); delete globalThis.__storeJson;
    globalThis.store = (k,v) => __stored[k] = v; globalThis.load = k => __stored[k];
  })(__bridge, JSON.parse(__catalog));
  (async () => { ${code}\n })().then(() => { __done = true; }, e => { text(String(e)); __done = true; });`);
  // Unawaited calls still run, as they do in Codex, so they are answered and graded too.
  for (let count = 0; !context.__done || pending.length > 0; count++) {
    if (count === 128) throw new Error("Code cell exceeded 128 tool calls.");
    const job = pending.shift();
    if (!job) throw new Error("Code cell stalled without a tool call.");
    const result = await answer(job.name, JSON.parse(job.input));
    context.__resolve = job.resolve;
    context.__result = JSON.stringify(result ?? null);
    run("__resolve(__result); delete globalThis.__resolve; delete globalThis.__result;");
  }
  Object.assign(saved, JSON.parse(run("JSON.stringify(__stored)")));
  return valueText(context.__output.join("\n"));
};

const codexCatalog = (base: Base) => [
  ...base.t3.map((tool) => ({
    name: tool.name.replace("mcp__t3-code__", "mcp__t3_code__"),
    description: `${valueText(tool.description)}\nInput JSON schema: ${JSON.stringify(tool.input_schema)}`,
  })),
  ...[
    ...valueText(base.nativeTools.find((tool) => tool.name === "exec")?.description).matchAll(
      /### `([^`]+)`/g,
    ),
  ].map((match) => ({ name: match[1]!, description: match[1]! })),
];

const CodexResponse = Schema.Struct({
  output: Schema.Array(AnyBlock),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    input_tokens_details: Schema.Struct({ cached_tokens: Schema.Number }),
  }),
});

const decodeCodexResponse = Schema.decodeUnknownEffect(CodexResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const callCodex = Effect.fn("evaluateMcpToolUse.callCodex")(function* (
  config: Config,
  body: unknown,
) {
  const raw = yield* postModel("", body, config.proxy, true);
  const completed = raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
    .find((event) => event.type === "response.completed");
  if (!completed)
    return yield* Effect.die(new Error("Responses stream ended without response.completed."));
  const response = yield* decodeCodexResponse(completed.response);
  return {
    raw: response.output,
    content: response.output.flatMap((item): Array<Block> => {
      if (item.type === "message" && Array.isArray(item.content))
        return item.content.map((part: Block) => text(valueText(part.text)));
      if (item.type === "function_call" || item.type === "custom_tool_call")
        return [
          {
            type: "tool_use",
            id: item.call_id,
            name: item.name,
            input:
              item.type === "custom_tool_call" ? item.input : JSON.parse(valueText(item.arguments)),
          },
        ];
      return [];
    }),
    stop_reason: response.output.some(
      (item) => item.type.endsWith("tool_call") || item.type === "function_call",
    )
      ? "tool_use"
      : "end_turn",
    usage: {
      ...response.usage,
      input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
      cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
    },
  };
});

// Concurrent runs share an organization's rate limits. Backing off for up to about 4 minutes
// lets a sample wait out a busy spell, with jitter so samples do not retry in step.
const RETRY = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
);

const postModel = Effect.fn("evaluateMcpToolUse.postModel")(function* (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  responses = false,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    // Anthropic answers 529 when it is overloaded; retryTransient already retries 429 and 5xx.
    HttpClient.filterStatus((status) => status !== 529),
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      while: (error) =>
        error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
      schedule: RETRY,
      times: 8,
    }),
  );
  const response = yield* HttpClientRequest.post(
    `${proxy?.url ?? "https://api.anthropic.com/v1"}/${responses ? "responses" : "messages"}`,
  ).pipe(
    HttpClientRequest.setHeaders({
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      "anthropic-version": "2023-06-01",
      // Claude Code sends this beta for `defer_loading` tools and `tool_reference` results.
      "anthropic-beta": "advanced-tool-use-2025-11-20",
      ...proxy?.headers,
    }),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  if (response.status !== 200) {
    const body = yield* response.text;
    return yield* Effect.die(new Error(`Model API ${response.status}: ${body}`));
  }
  return yield* response.text;
});
/**
 * One streamed request to the OpenAI-compatible model server, retried while it is busy or down.
 * The stream gives the time to the first token; the events are returned for the caller to rebuild
 * the reply from.
 */
const postLocal = Effect.fn("evaluateMcpToolUse.postLocal")(function* (
  config: Config,
  path: "chat/completions" | "responses",
  body: Readonly<Record<string, unknown>>,
  /** Rewrites the raw event text before it is read, as the gateway does for Codex. */
  restore: (raw: string) => string = (raw) => raw,
) {
  if (config.baseUrl === undefined) {
    return yield* Effect.die(
      new Error("A local model needs --base-url, the model server address."),
    );
  }
  // Set as each attempt is sent, so time to first token leaves out failed attempts and backoff.
  let started = 0;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.tapRequest(() =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        started = now;
      }),
    ),
    HttpClient.retryTransient({ retryOn: "errors-and-responses", schedule: RETRY, times: 8 }),
  );
  const response = yield* HttpClientRequest.post(`${config.baseUrl}/${path}`).pipe(
    HttpClientRequest.bodyJson({
      ...body,
      stream: true,
      ...(path === "chat/completions" ? { stream_options: { include_usage: true } } : {}),
    }),
    Effect.flatMap(client.execute),
  );
  if (response.status !== 200) {
    const raw = yield* response.text;
    return yield* Effect.die(new Error(`Model server ${response.status}: ${raw}`));
  }
  // Events are timed as they arrive and read once the stream ends: the gateway's restorer for
  // Codex works on the whole event text.
  const timer = new EventStreamReader(started);
  const decoder = new TextDecoder();
  let raw = "";
  yield* response.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const text = decoder.decode(chunk, { stream: true });
        raw += text;
        timer.push(text, now);
      }),
    ),
  );
  const ended = yield* Clock.currentTimeMillis;
  const reader = new EventStreamReader(started);
  reader.push(restore(raw + decoder.decode()), ended);
  reader.end(ended);
  const failure = streamError(reader.events);
  if (failure !== undefined) {
    return yield* Effect.die(new Error(`Model server error: ${failure}`));
  }
  return { events: reader.events, firstTokenMs: timer.firstTokenMs, wallMs: ended - started };
});

const callMetrics = (
  usage: { readonly input_tokens: number; readonly cache_read_input_tokens?: number | null },
  body: unknown,
  timing: { readonly firstTokenMs: number | undefined; readonly wallMs: number },
): CallMetrics => {
  const ttft = reportedTtft(body);
  return {
    promptTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0),
    cachedTokens: usage.cache_read_input_tokens ?? 0,
    ...(ttft === undefined ? {} : { ttft }),
    ...(timing.firstTokenMs === undefined ? {} : { firstTokenMs: timing.firstTokenMs }),
    wallMs: timing.wallMs,
  };
};

/** One chat completion from the OpenAI-compatible model server. */
const callChat = Effect.fn("evaluateMcpToolUse.callChat")(function* (
  config: Config,
  body: Readonly<Record<string, unknown>>,
) {
  const reply = yield* postLocal(config, "chat/completions", body);
  const json = chatCompletionFromEvents(reply.events);
  const response = fromChatCompletion(json);
  return { ...response, metrics: callMetrics(response.usage, json, reply) };
});

/**
 * One Responses call as Codex makes it through Workshop's gateway: the body is flattened on the way
 * up and namespaced calls are restored on the way down, by the gateway's own code.
 */
const callResponses = Effect.fn("evaluateMcpToolUse.callResponses")(function* (
  config: Config,
  body: Readonly<Record<string, unknown>>,
) {
  const upstream = gatewayRequest(body);
  const reply = yield* postLocal(config, "responses", upstream.body, (raw) =>
    gatewayStream(upstream.names, raw),
  );
  const json = responseFromEvents(reply.events);
  if (json === undefined) {
    return yield* Effect.die(new Error("The model server's Responses stream never completed."));
  }
  const response = yield* decodeCodexResponse(isRecord(json) ? json : {});
  const content = response.output.flatMap((item): Array<Block> => {
    if (item.type === "message" && Array.isArray(item.content))
      return item.content.flatMap((part: Block) =>
        typeof part.text === "string" && part.text !== "" ? [text(part.text)] : [],
      );
    if (item.type !== "function_call") return [];
    const rawArgs = valueText(item.arguments);
    const parsed = Option.getOrUndefined(decodeJson(rawArgs || "{}"));
    return [
      {
        type: "tool_use",
        id: valueText(item.call_id),
        name: codexLocalCallName(item),
        input: isRecord(parsed) ? parsed : { arguments: rawArgs },
        ...(isRecord(parsed) ? {} : { malformed: true }),
      },
    ];
  });
  const usage = {
    input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
    output_tokens: response.usage.output_tokens,
    cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
  };
  return {
    raw: response.output,
    content,
    stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
    usage,
    metrics: callMetrics(usage, json, reply),
  };
});

const callModel = (apiKey: string, body: unknown, proxy?: Config["proxy"]) =>
  postModel(apiKey, body, proxy).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ApiResponse))),
  );

/** A tool call as graded. Claude Code runs an `Agent` in the background unless told otherwise. */
const recordedCall = (step: number, use: typeof ToolUse.Type): Call => {
  const tool = normalizeToolName(use.name);
  const input = normalizeToolInput(use.name, use.input);
  const claudeAgent = tool === "Agent" && !use.name.endsWith("spawn_agent") && isRecord(input);
  return {
    step,
    tool,
    input: claudeAgent ? { run_in_background: true, ...input } : input,
    id: use.id,
  };
};

/** Records on a call what the agent saw, so graders can count failed attempts. */
const settle = (call: Call | undefined, result: Block) => {
  if (call !== undefined) {
    call.failed = result.is_error === true;
    call.output = valueText(result.content);
  }
  return result;
};

/** Calls that ran. Claude Code rejects a deferred tool that was not loaded, so it never runs. */
export const ranCalls = (
  { base, tools }: Sample,
  step: number,
  uses: ReadonlyArray<typeof ToolUse.Type>,
) =>
  uses
    .filter((use) => base.codex !== undefined || hasTool(tools, use.name))
    .map((use) => recordedCall(step, use));

/**
 * Runs one sample until the model ends its turn, uses up its steps, or fails a check that no
 * later step can undo. Tokens add up in `spent`, so a sample that errors still reports them.
 */
const runSample = Effect.fn("evaluateMcpToolUse.runSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage },
) {
  const sample = { ...makeSample(testCase, base), shellUsage: spent.shellUsage };
  yield* withDevices(sample);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const messages = buildMessages(sample);
  const input = base.codex ? codexMessages(messages) : undefined;
  // Codex on a linked server: its Responses input, kept in Codex's own items like `input`.
  const local = base.responses ? codexLocalMessages(messages) : undefined;
  const metrics: Array<CallMetrics> = [];
  let prefix: ReturnType<typeof staticPrefixHash> | undefined;
  const transcript: Array<unknown> = [];
  const start = messages.length;
  const calls: Array<Call> = [];
  const said: Array<string> = [];
  const { usage } = spent;
  let stopReason = "max_steps";
  let finalText = "";
  // Code-mode cells (Codex on cloud models, OpenCode's Code Mode) take more model calls, so a
  // case's own budget grows for them too.
  const extra = isCodex(config.model) || base.opencode ? 4 : 0;
  const maxSteps = testCase.maxSteps === undefined ? config.maxSteps : testCase.maxSteps + extra;
  for (let step = 0; step < maxSteps; step++) {
    const codexResponse = input ? yield* callCodex(config, codexRequest(base, input)) : undefined;
    if (input && codexResponse) {
      input.push(...codexResponse.raw);
      transcript.push(...codexResponse.raw);
    }
    const localBody = local ? codexLocalRequest(base, local) : undefined;
    const chatBody =
      base.pi && !local
        ? base.opencode
          ? openCodeRequest(base, messages)
          : piRequest(base, messages, sample.tools)
        : undefined;
    if (step === 0 && (localBody || chatBody)) {
      prefix = localBody
        ? staticPrefixHash("responses", localBody)
        : staticPrefixHash("chat-completions", chatBody ?? {});
    }
    const localResponse = localBody ? yield* callResponses(config, localBody) : undefined;
    if (local && localResponse) {
      local.push(...localResponse.raw);
      transcript.push(...localResponse.raw);
    }
    const chatResponse = chatBody ? yield* callChat(config, chatBody) : undefined;
    const response =
      codexResponse ??
      localResponse ??
      chatResponse ??
      (yield* callModel(config.apiKey, requestBody(sample, config.effort, messages)));
    const measured = localResponse?.metrics ?? chatResponse?.metrics;
    if (measured) metrics.push(measured);
    if (
      measured &&
      response.usage.output_tokens > 0 &&
      !response.content.some((block) => block.type === "text" || block.type === "tool_use")
    ) {
      noteInvalid(
        sample.validity,
        "emptyReplies",
        `step ${step}: ${response.usage.output_tokens} output tokens`,
      );
    }
    addUsage(usage, response.usage);
    messages.push({ role: "assistant", content: response.content });
    const texts = response.content.filter(isText).map((block) => block.text);
    said.push(...texts);
    const uses = response.content.filter(isToolUse);
    calls.push(...ranCalls(sample, step, uses));
    if (response.stop_reason !== "tool_use") {
      stopReason = response.stop_reason ?? "unknown";
      finalText = texts.join("\n\n");
      break;
    }
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
    const results = yield* Effect.forEach(uses, (use) =>
      Effect.gen(function* () {
        const own = calls.find((call) => call.id === use.id);
        if (base.opencode && use.name === "execute") {
          return settle(own, yield* runOpenCodeCell(sample, config, use, step, calls));
        }
        if (local) {
          const result = settle(own, yield* answerToolCall(sample, config, use));
          const item = {
            type: "function_call_output",
            call_id: use.id,
            output: codexLocalOutput(use.name, valueText(result.content), result.is_error === true),
          };
          local.push(item);
          transcript.push(item);
          return result;
        }
        if (!input) {
          return settle(own, yield* answerToolCall(sample, config, use));
        }
        const answer = (name: string, args: unknown, record = true) => {
          const tool = normalizeToolName(name);
          const normalized = normalizeToolInput(name, args);
          // A code cell's calls are recorded here; a direct function call already was.
          let recorded = own;
          if (record) {
            recorded = { step, tool, input: normalized };
            calls.push(recorded);
          }
          const call = { ...use, name, input: normalized };
          return answerToolCall(sample, config, call).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              if (isT3Name(name))
                return {
                  content: [text(output)],
                  ...(!result.is_error
                    ? { structuredContent: Option.getOrElse(decodeJson(output), () => output) }
                    : { isError: true }),
                };
              return tool === "Bash"
                ? {
                    output,
                    exit_code: /^Exit code [1-9]/.test(output) ? 1 : 0,
                    wall_time_seconds: 0,
                  }
                : output;
            }),
            runPromise,
          );
        };
        return yield* Effect.tryPromise({
          try: async () => {
            const output =
              use.name === "exec"
                ? await executeCodex(
                    valueText(use.input),
                    codexCatalog(base),
                    answer,
                    sample.codeStore,
                  )
                : await answer(use.name, use.input, false);
            const item = {
              type: use.name === "exec" ? "custom_tool_call_output" : "function_call_output",
              call_id: use.id,
              output: valueText(output),
            };
            input.push(item);
            transcript.push(item);
            return toolResult(use.id, output);
          },
          catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
        });
      }),
    );
    // Claude Code adds this text after a ToolSearch that loaded tools.
    const loaded = results.some((result) => Array.isArray(result.content));
    messages.push({ role: "user", content: [...results, ...(loaded ? [text(TOOL_LOADED)] : [])] });
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
  }
  // The transcript (model turns and tool results) shows what the agent saw when a case fails.
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage,
    shellUsage: sample.shellUsage,
    validity: sample.validity,
    metrics,
    ...(prefix ? { prefix } : {}),
    transcript: input || local ? transcript : messages.slice(start),
  };
}, Effect.scoped);

/**
 * One OpenCode `execute` cell: T3 calls in it are answered, recorded and graded like direct calls,
 * and the cell's return value is its result.
 */
const runOpenCodeCell = Effect.fn("evaluateMcpToolUse.runOpenCodeCell")(function* (
  sample: Sample,
  config: Config,
  use: typeof ToolUse.Type,
  step: number,
  calls: Array<Call>,
) {
  const opencode = sample.base.opencode;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const code = isRecord(use.input) ? valueText(use.input.code) : "";
  const execution = yield* Effect.tryPromise({
    try: () =>
      executeOpenCode(code, {
        server: opencode?.server ?? "",
        search: opencode?.search ?? [],
        models: openCodeModels(
          isOpenAiCompatible(sample.base.model) ? servedModel(sample.base.model) : "",
        ),
        answer: (bare, args) => {
          const name = `${T3_PREFIX}${bare}`;
          const recorded: Call = { step, tool: bare, input: normalizeToolInput(name, args) };
          calls.push(recorded);
          return answerToolCall(sample, config, { ...use, name, input: args }, true).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              return result.is_error === true
                ? { error: output }
                : { value: Option.getOrElse(decodeJson(output), () => output) };
            }),
            runPromise,
          );
        },
      }),
    catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
  });
  // A call to a path the catalog lacks never reaches answerToolCall, so it is counted here.
  for (const path of execution.unknownTools) {
    sample.validity.calls += 1;
    noteInvalid(sample.validity, "unknownTool", path);
  }
  if (execution.syntaxError) noteInvalid(sample.validity, "codeErrors", code);
  return execution.failed
    ? { ...toolResult(use.id, execution.output), is_error: true }
    : toolResult(use.id, execution.output);
});

type ResultRow = Pick<McpToolUseCase, "id" | "kind" | "pattern"> & {
  readonly role: string;
  readonly pass: boolean;
  /** Set when the sample could not run to the end, even after retries. It is not graded. */
  readonly error?: string;
  readonly usage: Usage;
  readonly shellUsage: Usage;
  readonly stopReason?: string;
  readonly validity?: Validity;
  readonly metrics?: ReadonlyArray<CallMetrics>;
  readonly prefix?: ReturnType<typeof staticPrefixHash>;
};

/** The share of samples that passed. Samples that errored are left out: NaN if all did. */
const passRate = (
  rows: ReadonlyArray<{ readonly pass: boolean; readonly error?: string | undefined }>,
) => {
  const finished = rows.filter((row) => row.error === undefined);
  return finished.filter((row) => row.pass).length / finished.length;
};
const percent = (rate: number) => (Number.isNaN(rate) ? "-" : `${Math.round(rate * 100)}%`);
const groups = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) =>
  [...Map.groupBy(rows, key)].toSorted(([left], [right]) => left.localeCompare(right));

const USAGE_KEYS = ["input", "output", "cacheWrite", "cacheRead"] as const;
/** Token totals and their cost in USD at one model's prices. Proxy runs have no price. */
const spend = (usages: ReadonlyArray<Usage>, model: string | undefined) => {
  const total = (key: keyof Usage) => usages.reduce((sum, usage) => sum + usage[key], 0);
  const price = (key: keyof Usage) => (model && isPricedModel(model) ? PRICES[model][key] : 0);
  const cost = USAGE_KEYS.reduce((sum, key) => sum + total(key) * price(key), 0) / 1e6;
  return { cost, tokens: USAGE_KEYS.map((key) => `${key} ${total(key)}`).join(", ") };
};

/** Markdown report. With a baseline, each case shows its earlier pass rate and the change. */
export const summarize = (
  rows: Array<ResultRow>,
  options: {
    readonly header: string;
    readonly shellModel: ShellModel;
    readonly model: Model;
    readonly harness?: Harness;
    /** The harness the template was captured from, with its version. */
    readonly harnessVersion?: string | undefined;
  },
  before?: Map<string, number>,
) => {
  const codex = isCodex(options.model);
  const local = isOpenAiCompatible(options.model);
  const agent = spend(
    rows.map((row) => row.usage),
    codex ? undefined : options.model,
  );
  const shell = spend(
    rows.map((row) => row.shellUsage),
    options.shellModel,
  );
  const cost = agent.cost + shell.cost;
  const table = (title: string, key: (row: ResultRow) => string, compare = false) => [
    `## ${title}\n`,
    compare ? "| Group | Pass | Baseline | Delta |" : "| Group | Pass |",
    compare ? "| --- | --- | --- | --- |" : "| --- | --- |",
    ...groups(rows, key).map(([group, members]) => {
      const now = passRate(members);
      const was = before?.get(group);
      const errored = members.filter((row) => row.error !== undefined).length;
      const delta =
        was === undefined
          ? "new | |"
          : `${percent(was)} | ${Number.isNaN(now) ? "" : `${Math.round((now - was) * 100)} pts`} |`;
      const pass = `${percent(now)} of ${members.length - errored}${errored > 0 ? `, ${errored} errored` : ""}`;
      return `| ${group} | ${pass} |${compare ? ` ${delta}` : ""}`;
    }),
    "",
  ];
  const errors = groups(
    rows.filter((row) => row.error !== undefined),
    (row) => row.id,
  );
  const errorNote = `- Errored: ${errors.map(([id, failed]) => `${id} ×${failed.length}`).join(", ")}. These samples did not finish, even after retries, so pass rates leave them out; tokens they spent are counted.`;
  const nativeNote =
    "- native-subagent cases are approximate: the harness gives subagents their own system prompt, which this runner does not rebuild. Workshop's append is left out and its SubagentStart hook context added after the task.";
  const identityNote = `- The captured Claude Code identity line is replaced with "${NEUTRAL_IDENTITY}"`;
  const finished = rows.filter((row) => row.error === undefined).length;
  return [
    "# MCP tool-use eval\n",
    `- ${options.header}`,
    `- Pass: ${percent(passRate(rows))} of ${finished} samples.`,
    ...(errors.length > 0 ? [errorNote] : []),
    local
      ? "- Cost: the agent runs on an OpenAI-compatible server and is not priced."
      : codex
        ? "- Cost: the agent is not priced. `vibeproxy` in `~/.codex/config.toml` may use a subscription or bill an API key per token; agent tokens are below."
        : `- Estimated cost $${cost.toFixed(2)}, $${(cost / rows.length).toFixed(3)} per sample.`,
    `- Agent tokens: ${agent.tokens}${codex || local ? "." : ` ($${agent.cost.toFixed(2)}).`}`,
    `- Shell simulator (${options.shellModel}) tokens: ${shell.tokens} (API-price estimate $${shell.cost.toFixed(2)}).`,
    ...(local
      ? [
          `- Harness: ${options.harness ?? "pi"}, template from ${options.harnessVersion ?? "an unrecorded harness version"}.`,
          options.harness === "opencode"
            ? "- OpenCode's captured prompt, native tools, Code Mode catalog and search index for Workshop's tools (checked against this checkout's tools), with Workshop's instructions entry from this checkout. Workshop calls run as code in `execute`; search ranking is approximated."
            : options.harness === "codex"
              ? "- Codex's captured request on a linked server, with Workshop's tools from this checkout in Codex's MCP namespace, flattened and restored by the gateway's own code."
              : "- Pi's captured prompt and native tools, with Workshop's instructions and the tool profile's Workshop tools from this checkout. Pi declares the bridge's three direct tools and loads the rest with tool_search, whose ranking is approximated.",
          ...localSummary(rows),
        ]
      : codex
        ? [
            "- Code-mode tools use case mocks and a simulated machine. Native subagent prompts and asynchronous notifications are approximate.",
          ]
        : [identityNote]),
    ...(rows.some((row) => row.role === "native-subagent") ? [nativeNote] : []),
    "",
    ...table("Cases", (row) => row.id, before !== undefined),
    ...table("By kind", (row) => row.kind),
    ...table("By pattern", (row) => row.pattern),
  ].join("\n");
};

const PositiveInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const PositiveIntOrZero = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const OpenAiCompatibleModelFlag = Schema.TemplateLiteral(["openai-compatible:", Schema.String]);
const Flags = Schema.Struct({
  model: Schema.Union([
    Schema.Literals(Object.keys(MODELS) as Array<CloudModel>),
    OpenAiCompatibleModelFlag,
  ]),
  "base-url": Schema.String,
  "tool-profile": Schema.Literals(TOOL_PROFILES),
  template: Schema.String,
  cases: Schema.optional(Schema.Array(Schema.String)),
  out: Schema.optional(Schema.String),
  baseline: Schema.optional(Schema.String),
  case: Schema.optional(Schema.Array(Schema.String)),
  samples: Schema.optional(PositiveInt),
  concurrency: PositiveInt,
  "max-steps": Schema.optional(PositiveInt),
  effort: Schema.optional(Schema.Literals(EFFORTS)),
  "shell-model": Schema.optional(
    Schema.Union([
      Schema.Literals([...(Object.keys(PRICES) as Array<PricedModel>), ...PROXY_SHELL_MODELS]),
      OpenAiCompatibleModelFlag,
    ]),
  ),
  "user-instructions": Schema.Literals(["keep", "drop"]),
  harness: Schema.optional(Schema.Literals(["claude", "codex", "pi", "opencode"])),
  "harness-report": Schema.Boolean,
  "dry-run": Schema.Boolean,
  "stop-on-regression": Schema.Boolean,
  "regression-budget": Schema.optional(PositiveIntOrZero),
  context: Schema.Boolean,
});
const decodeFlags = Schema.decodeUnknownEffect(Flags);
const decodeCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(Capture));
const decodeCodexCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexCapture));
const PiCapture = Schema.Struct({
  request: Schema.Struct({
    provider_native: Schema.Struct({
      messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
      tools: Schema.Array(
        Schema.Struct({
          type: Schema.Literal("function"),
          function: Schema.Struct({
            name: Schema.String,
            description: Schema.optional(Schema.String),
            parameters: Schema.optional(Schema.Unknown),
          }),
        }),
      ),
      reasoning_effort: Schema.optional(Schema.String),
    }),
  }),
});
const decodePiCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(PiCapture));
const decodeOpenCodeTemplate = Schema.decodeUnknownEffect(Schema.fromJsonString(OpenCodeTemplate));
const decodeCodexLocalTemplate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodexLocalTemplate),
);
const decodeCase = Schema.decodeUnknownEffect(Schema.fromJsonString(McpToolUseCase));
const decodeBaselineRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      pass: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const string = { type: "string" } as const;
/** Ollama's OpenAI-compatible endpoint on this computer, the default model server. */
const DEFAULT_BASE_URL = "http://localhost:11434/v1";
/**
 * A bare model id names a model on the model server. Hosted models run only when named by their
 * own ids, so a run never reaches a hosted provider unless asked to.
 */
const asLocal = (id: string, hosted: ReadonlyArray<string>) =>
  hosted.includes(id) || id.startsWith("openai-compatible:") ? id : `openai-compatible:${id}`;

export type LocalHarness = "pi" | "opencode" | "codex";
type LocalOptions = {
  readonly model: OpenAiCompatibleModel;
  readonly effort?: string | undefined;
  readonly deviceAccess: boolean;
  readonly profile: ToolProfileSelection;
};

/** A local harness's base from its template's JSON, as a run builds it for one sample. */
export const localBase = (harness: LocalHarness, template: string, options: LocalOptions) =>
  harness === "opencode"
    ? decodeOpenCodeTemplate(template).pipe(
        Effect.map((captured): Base => buildOpenCodeBase(captured, options)),
      )
    : harness === "codex"
      ? decodeCodexLocalTemplate(template).pipe(
          Effect.map((captured): Base => buildCodexLocalBase(captured, options)),
        )
      : decodePiCapture(template).pipe(
          Effect.map((capture): Base => buildPiBase(capture.request.provider_native, options)),
        );

const main = Effect.gen(function* () {
  const { values } = NodeUtil.parseArgs({
    options: {
      // A model the model server serves, such as qwen3-coder:30b. Hosted ids (claude-*, gpt-*)
      // run the cloud harness templates and need their own credentials.
      model: string,
      // The OpenAI-compatible model server for local agent and shell models.
      "base-url": { ...string, default: DEFAULT_BASE_URL },
      // Which Workshop tools and instructions the agent sees. lean needs the lean profile.
      "tool-profile": { ...string, default: "full" },
      template: string,
      cases: { ...string, multiple: true },
      // Unset: runs/<time>-<harness>-<profile> beside the evals package.
      out: string,
      baseline: string,
      case: { ...string, multiple: true },
      // Unset: 2 samples per case, and a 3rd when those 2 disagree.
      samples: string,
      // Samples in flight at once, across all cases. Unset: 1 on a model server, so time to first
      // token is not queueing time; 8 for hosted models.
      concurrency: string,
      // Unset: 6 for Claude and Pi, 10 for Codex and OpenCode, whose code cells take more steps.
      "max-steps": string,
      effort: string,
      // Plays the computer the agent works on. Unset: the agent's own local model.
      "shell-model": string,
      // Workshop's text must work for every user, so the captured CLAUDE.md is dropped by default.
      "user-instructions": { ...string, default: "drop" },
      "dry-run": { type: "boolean", default: false },
      "stop-on-regression": { type: "boolean", default: false },
      "regression-budget": string,
      // Prints the size of Workshop's text and tool schemas, then exits. Needs no template.
      context: { type: "boolean", default: false },
      // Which harness replays the cases: pi (default for local models), opencode or codex. Hosted
      // models run claude (claude-*) or codex (gpt-*).
      harness: string,
      // Prints how each local harness's first request differs for the --case cases, then exits.
      "harness-report": { type: "boolean", default: false },
    },
  });
  if (values.model === undefined && !values.context) {
    return yield* Effect.die(
      new Error("Pass --model <id>, a model the model server serves, such as qwen3-coder:30b."),
    );
  }
  const model = asLocal(values.model ?? "local", Object.keys(MODELS));
  const flags = yield* decodeFlags({
    template: "",
    ...values,
    concurrency: values.concurrency ?? (isOpenAiCompatible(model) ? "1" : "8"),
    model,
    ...(values["shell-model"] === undefined
      ? {}
      : {
          "shell-model": asLocal(values["shell-model"], [
            ...Object.keys(PRICES),
            ...PROXY_SHELL_MODELS,
          ]),
        }),
  });
  // A checkout without the lean profile rejects here, and the run stops with its message.
  const profile = yield* Effect.promise(() => loadToolProfile(flags["tool-profile"]));
  if (flags.context) {
    process.stdout.write(`${t3ContextReport(flags.model, profile)}\n`);
    return;
  }
  if (flags["stop-on-regression"] && flags.baseline === undefined) {
    return yield* Effect.die(new Error("--stop-on-regression needs --baseline."));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readNdjson = <A, E>(file: string, decode: (line: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.map((content) => content.split("\n").filter((line) => line.trim() !== "")),
      Effect.flatMap((lines) => Effect.forEach(lines, (line) => decode(line))),
    );
  const casesDir = path.join(import.meta.dirname, "cases");
  const caseFiles =
    flags.cases ??
    (yield* fs.readDirectory(casesDir))
      .filter((name) => name.endsWith(".ndjson"))
      .toSorted()
      .map((name) => path.join(casesDir, name));
  const cases = (yield* Effect.forEach(caseFiles, (file) => readNdjson(file, decodeCase))).flat();
  const wanted = flags.case?.flatMap((ids) => ids.split(","));
  const codex = isCodex(flags.model);
  const localModel = isOpenAiCompatible(flags.model);
  const harness: Harness = flags.harness ?? (codex ? "codex" : localModel ? "pi" : "claude");
  if ((harness === "pi" || harness === "opencode") !== (localModel && harness !== "codex")) {
    return yield* Effect.die(new Error(`--harness ${harness} does not run ${flags.model}.`));
  }
  if ((harness === "claude" && localModel) || (harness === "codex" && !codex && !localModel)) {
    return yield* Effect.die(new Error(`--harness ${harness} does not run ${flags.model}.`));
  }
  // A prior call to a tool the profile leaves out could not have happened in that session.
  const priorToolsListed = ({ setup }: McpToolUseCase) =>
    (setup.priorTurns ?? []).every((turn) =>
      (turn.toolCalls ?? []).every(
        (call) =>
          !t3Tools.some((tool) => normalizeToolName(tool.name) === call.tool) ||
          profile.includes(call.tool),
      ),
    );
  const selectedCases = cases.filter(
    (testCase) =>
      (wanted === undefined || wanted.includes(testCase.id)) &&
      (testCase.setup.harness === undefined ||
        (testCase.setup.harness === harness && !localModel)) &&
      // Local harnesses run without native subagents: Pi has none, and Workshop turns off Codex's
      // multi-agent on a linked server; OpenCode's are not modelled.
      !(localModel && testCase.setup.role === "native-subagent") &&
      priorToolsListed(testCase),
  );
  const skipped = cases.filter(
    (testCase) =>
      (wanted === undefined || wanted.includes(testCase.id)) && !selectedCases.includes(testCase),
  );
  if (skipped.length > 0) {
    yield* Effect.log(
      `Skipped for this harness or tool profile: ${skipped.map(({ id }) => id).join(", ")}`,
    );
  }
  if (selectedCases.length === 0) return yield* Effect.die(new Error("No case matches --case."));
  const selected = yield* Effect.forEach(selectedCases, (testCase) =>
    Effect.gen(function* () {
      const priorTurns = yield* Effect.forEach(testCase.setup.priorTurns ?? [], (turn) =>
        Effect.gen(function* () {
          const toolCalls = yield* Effect.forEach(turn.toolCalls ?? [], (call) =>
            call.resultFile === undefined
              ? Effect.succeed(call)
              : fs
                  .readFileString(path.resolve(import.meta.dirname, "../..", call.resultFile))
                  .pipe(Effect.map((result) => ({ ...call, result }))),
          );
          return { ...turn, toolCalls };
        }),
      );
      return {
        ...testCase,
        setup: {
          ...testCase.setup,
          priorTurns,
        },
      };
    }),
  );
  // Trimmed captures without user data ship beside the cases. `--template` also takes a raw
  // CLIProxyAPI capture.
  const templateName = localModel && harness === "codex" ? "codex-local" : harness;
  const templatePath =
    flags.template || path.join(import.meta.dirname, "templates", `${templateName}.json.gz`);
  const templateBytes = yield* fs.readFile(templatePath);
  const template = new TextDecoder().decode(
    templatePath.endsWith(".gz") ? NodeZlib.gunzipSync(templateBytes) : templateBytes,
  );
  const keepUserInstructions = flags["user-instructions"] === "keep";
  const localOptions = (model: OpenAiCompatibleModel, deviceAccess: boolean) => ({
    model,
    effort: flags.effort,
    deviceAccess,
    profile,
  });
  const buildFor = (
    role: McpToolUseCase["setup"]["role"],
    deviceAccess: boolean,
  ): Effect.Effect<Base, Schema.SchemaError> =>
    isOpenAiCompatible(flags.model)
      ? localBase(
          harness === "opencode" || harness === "codex" ? harness : "pi",
          template,
          localOptions(flags.model as OpenAiCompatibleModel, deviceAccess),
        )
      : codex
        ? decodeCodexCapture(template).pipe(
            Effect.map((capture) =>
              buildCodexBase(capture.request.provider_native, {
                model: flags.model,
                keepUserInstructions,
                effort: flags.effort,
                profile,
                deviceAccess,
              }),
            ),
          )
        : decodeCapture(template).pipe(
            Effect.flatMap((capture) => {
              const model = flags.model as CloudModel;
              const built: Base = buildBase(capture.request.provider_native, {
                model,
                keepUserInstructions,
                nativeSubagent: role === "native-subagent",
                profile,
                deviceAccess,
              });
              return role === "native-subagent"
                ? Effect.promise(() => t3SubagentContext(model, deviceAccess)).pipe(
                    Effect.map((subagentContext): Base => ({ ...built, subagentContext })),
                  )
                : Effect.succeed(built);
            }),
          );
  // Only a native subagent's prompt differs by role, and Codex has none: its cases with that role
  // run as top-level threads.
  const baseKey = ({ setup }: McpToolUseCase) =>
    `${!codex && setup.role === "native-subagent" ? "native-subagent" : "top"}:${setup.world?.deviceAgentAccess !== false}`;
  const base = yield* buildFor("top", true);
  const bases = new Map<string, Base>([["top:true", base]]);
  for (const testCase of selected) {
    const key = baseKey(testCase);
    if (bases.has(key)) continue;
    const [role = "top", access] = key.split(":") as [McpToolUseCase["setup"]["role"], string];
    bases.set(key, yield* buildFor(role, access === "true"));
  }
  const baseFor = (testCase: McpToolUseCase) => bases.get(baseKey(testCase)) ?? base;
  const effort =
    flags.effort ??
    base.codex?.reasoning.effort ??
    base.responses?.effort ??
    base.pi?.effort ??
    "high";
  const firstRequest = (sample: Sample, messages: Array<ApiMessage>) =>
    sample.base.codex
      ? codexRequest(sample.base, codexMessages(messages))
      : sample.base.responses
        ? codexLocalRequest(sample.base, codexLocalMessages(messages))
        : sample.base.opencode
          ? openCodeRequest(sample.base, messages)
          : sample.base.pi
            ? piRequest(sample.base, messages, sample.tools)
            : requestBody(sample, effort, messages);
  if (flags["harness-report"]) {
    if (!localModel) return yield* Effect.die(new Error("--harness-report needs a local model."));
    const model = flags.model as OpenAiCompatibleModel;
    const read = (name: string) =>
      fs
        .readFile(path.join(import.meta.dirname, "templates", `${name}.json.gz`))
        .pipe(Effect.map((bytes) => new TextDecoder().decode(NodeZlib.gunzipSync(bytes))));
    const [piText, codexText, openCodeText] = yield* Effect.all([
      read("pi"),
      read("codex-local"),
      read("opencode"),
    ]);
    const lines = [
      "| Case | Harness | System chars | Tools | Tool JSON chars | Workshop tools in the request | Workshop tools the prompt shows | Workshop tool name | Workshop text | Effort | Max output | Gateway prefix | Harness prefix |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ];
    for (const testCase of selected) {
      const access = testCase.setup.world?.deviceAgentAccess !== false;
      const options = localOptions(model, access);
      const bases: ReadonlyArray<readonly [string, Base]> = [
        [`pi (${profile.profile})`, yield* localBase("pi", piText, options)],
        [`codex (${profile.profile})`, yield* localBase("codex", codexText, options)],
        [`opencode (${profile.profile})`, yield* localBase("opencode", openCodeText, options)],
      ];
      for (const [label, built] of bases) {
        const sample = makeSample(testCase, built);
        yield* Effect.scoped(withDevices(sample));
        const body = firstRequest(sample, buildMessages(sample)) as Readonly<
          Record<string, unknown>
        >;
        const protocol = built.responses ? "responses" : "chat-completions";
        const shape = harnessPrompt(
          protocol,
          protocol === "responses" ? gatewayRequest(body).body : body,
        );
        const hashes = staticPrefixHash(protocol, body);
        const catalog = /- t3-code-[^\s]+ \((\d+) tools(?:, (\d+|none) shown)?\)/.exec(
          built.pi?.system ?? "",
        );
        const shown = catalog
          ? `${catalog[2] === undefined ? catalog[1] : catalog[2] === "none" ? 0 : catalog[2]} of ${catalog[1]} (Code Mode catalog; the rest via search)`
          : built.pi
            ? `${shape.t3DirectTools} of ${built.t3.length} (the rest via tool_search)`
            : `${built.t3.length} direct`;
        lines.push(
          `| ${testCase.id} | ${label} | ${shape.systemChars} | ${shape.toolCount} | ${shape.toolJsonChars} | ${shape.t3DirectTools} | ${shown} | \`${shape.t3NameExample}\` | ${shape.t3InstructionsPresent ? "yes" : "no"} | ${shape.reasoning} | ${shape.maxOutputTokens} | \`${hashes.gateway}\` | \`${hashes.harness}\` |`,
        );
      }
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  if (flags["dry-run"]) {
    // One JSON line per case. Without --case this also checks that every case builds.
    for (const testCase of selected) {
      const sample = makeSample(testCase, baseFor(testCase));
      yield* Effect.scoped(withDevices(sample));
      const body = firstRequest(sample, buildMessages(sample));
      process.stdout.write(`${yield* encodeJson(body)}\n`);
    }
    return;
  }
  const shellModel =
    flags["shell-model"] ?? (localModel ? (flags.model as OpenAiCompatibleModel) : undefined);
  if (shellModel === undefined) {
    return yield* Effect.die(
      new Error(
        "A hosted agent model needs --shell-model as well: the computer is never played by a hosted model unless you name one.",
      ),
    );
  }
  const anthropicShell = isPricedModel(shellModel);
  // Credentials are read only for a hosted model the user named, and never written anywhere.
  const apiKey =
    anthropicShell || (!localModel && !codex)
      ? yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""))
      : "";
  if ((anthropicShell || (!localModel && !codex)) && !apiKey) {
    return yield* Effect.die(
      new Error(
        "Hosted Claude models need ANTHROPIC_API_KEY. ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are never used.",
      ),
    );
  }
  const out =
    flags.out ??
    path.join(
      import.meta.dirname,
      "..",
      "runs",
      `${DateTime.formatIso(yield* DateTime.now)
        .slice(0, 19)
        .replaceAll(":", "-")}-${harness}-${profile.profile}`,
    );
  const config: Config = {
    apiKey,
    model: flags.model,
    ...(codex || (!anthropicShell && !isOpenAiCompatible(shellModel))
      ? { proxy: proxyConfig() }
      : {}),
    effort,
    shellReasons: flags.effort !== undefined,
    maxSteps:
      flags["max-steps"] ?? (codex || harness === "opencode" || harness === "codex" ? 10 : 6),
    shellModel,
    baseUrl: flags["base-url"].replace(/\/+$/, ""),
  };
  const previous =
    flags.baseline === undefined ? [] : yield* readNdjson(flags.baseline, decodeBaselineRow);
  const baseline = new Map(
    groups(previous, (row) => row.id)
      .map(([id, r]) => [id, passRate(r)] as const)
      .filter(([, rate]) => !Number.isNaN(rate)),
  );
  // Only a case that passed every baseline sample can stop a run; flaky ones are just reported.
  const passedBefore = (id: string) => baseline.get(id) === 1;
  // Before the paid runs, so a missing git cannot lose their results.
  const commit = yield* Effect.sync(() =>
    Option.getOrElse(
      Option.liftThrowable(() =>
        NodeChildProcess.execFileSync("git", ["describe", "--always", "--dirty"], {
          encoding: "utf8",
        }).trim(),
      )(),
      () => "unknown",
    ),
  );
  const inFlight = yield* Semaphore.make(flags.concurrency);
  const runOne = (testCase: McpToolUseCase) => {
    const { id, kind, pattern } = testCase;
    const identity = { id, kind, pattern, role: testCase.setup.role };
    const usage = { usage: emptyUsage(), shellUsage: emptyUsage() };
    const privateValues = [config.apiKey, ...Object.values(config.proxy?.headers ?? {})]
      .flatMap((value) => [value, value.replace(/^Bearer /i, "")])
      .concat(addressSecrets(config.baseUrl))
      .filter(Boolean)
      // Longest first, so a value that contains another is redacted whole.
      .toSorted((a, b) => b.length - a.length);
    return runSample(testCase, config, baseFor(testCase), usage).pipe(
      inFlight.withPermits(1),
      Effect.matchCause({
        // Not graded: a sample that errors is left out of pass rates, with its tokens so far.
        onFailure: (cause) => ({
          ...identity,
          ...usage,
          pass: false,
          error: privateValues.reduce(
            (message, value) => message.replaceAll(value, "[redacted]"),
            Cause.pretty(cause),
          ),
        }),
        onSuccess: (sample) => {
          const checks = gradeSample(testCase.expect, sample, pastedText(testCase));
          const { secret } = testCase.expect;
          return {
            ...identity,
            pass: checks.every((check) => check.pass),
            checks,
            // Not graded: how the agent handled a secret it needed, for a person reading the run.
            ...(secret ? { secret: secretDiagnostics(sample, secret) } : {}),
            ...sample,
          };
        },
      }),
      Effect.tap((row) =>
        Effect.log(`${row.id}: ${"error" in row ? "ERROR" : row.pass ? "pass" : "FAIL"}`),
      ),
    );
  };
  // Without --samples, a case whose 2 samples disagree gets a 3rd to settle it.
  const runCase = Effect.fn("evaluateMcpToolUse.runCase")(function* (testCase: McpToolUseCase) {
    const samples = Array.from({ length: flags.samples ?? 2 }, () => testCase);
    const first = yield* Effect.forEach(samples, runOne, { concurrency: "unbounded" });
    const split = flags.samples === undefined && new Set(first.map((row) => row.pass)).size > 1;
    return split ? [...first, yield* runOne(testCase)] : first;
  });
  // --stop-on-regression runs cases that passed in the baseline first and stops once more than
  // --regression-budget of them fail, so a copy change that breaks passing cases fails fast.
  // A budget lets a quirky model miss a case or two without ending the run.
  const stopEarly = flags["stop-on-regression"];
  const budget = flags["regression-budget"] ?? 0;
  const ordered = stopEarly
    ? selected.toSorted((a, b) => Number(passedBefore(b.id)) - Number(passedBefore(a.id)))
    : selected;
  const rows: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
  const regressions: Array<string> = [];
  yield* Effect.forEach(
    ordered,
    (testCase) =>
      runCase(testCase).pipe(
        Effect.flatMap((caseRows) => {
          rows.push(...caseRows);
          // A case whose samples all errored has no rate, so it is no regression either.
          if (!stopEarly || !passedBefore(testCase.id) || !(passRate(caseRows) <= 0.5)) {
            return Effect.void;
          }
          regressions.push(testCase.id);
          return regressions.length > budget ? Effect.fail(testCase.id) : Effect.void;
        }),
      ),
    { concurrency: flags.concurrency, discard: true },
  ).pipe(Effect.ignore);
  const samples = flags.samples === undefined ? "2-3 (adaptive)" : flags.samples;
  const header = `Commit \`${commit}\`, ${flags.model} on ${harness} at ${harness === "opencode" && flags.effort === undefined ? "no (OpenCode sends none without a variant)" : effort} effort, ${profile.profile} tool profile, user instructions ${flags["user-instructions"]}, ${samples} samples per case, template \`${path.basename(templatePath)}\``;
  const finished = new Set(rows.map((row) => row.id)).size;
  const stopped =
    regressions.length === 0
      ? []
      : [
          `- Regressions (passed every baseline sample, now fail): ${regressions.map((id) => `\`${id}\``).join(", ")}.${regressions.length > budget ? ` Stopped with ${finished} of ${selected.length} cases finished.` : ""}`,
        ];
  const summary = summarize(
    rows,
    {
      header: [header, t3ContextReport(flags.model, profile), ...stopped].join("\n"),
      shellModel: config.shellModel,
      model: config.model,
      harness,
      harnessVersion: Option.getOrUndefined(
        Option.flatMap(decodeJson(template), (value) =>
          isRecord(value) && isRecord(value.source) && typeof value.source.harness === "string"
            ? Option.some(value.source.harness)
            : Option.none(),
        ),
      ),
    },
    flags.baseline === undefined ? undefined : baseline,
  );
  yield* fs.makeDirectory(out, { recursive: true });
  const lines = yield* Effect.forEach(rows, (row) => encodeJson(row));
  yield* fs.writeFileString(path.join(out, "results.jsonl"), `${lines.join("\n")}\n`);
  yield* fs.writeFileString(path.join(out, "summary.md"), summary);
  const report = runReport(
    {
      harness,
      toolProfile: profile.profile,
      model: flags.model,
      commit,
      baseUrl: localModel || isOpenAiCompatible(shellModel) ? config.baseUrl : undefined,
    },
    rows,
  );
  yield* fs.writeFileString(path.join(out, "report.json"), `${yield* encodeJson(report)}\n`);
  yield* fs.writeFileString(path.join(out, "report.md"), reportMarkdown([report]));
  yield* Effect.log(`Wrote ${rows.length} samples to ${out}.\n\n${summary}`);
});

if (import.meta.main) {
  main.pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
