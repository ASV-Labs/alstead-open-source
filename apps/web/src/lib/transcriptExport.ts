import { type EnvironmentThreadShell } from "@alstead/client-runtime/state/shell";
import type {
  ChatAttachment,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
} from "@alstead/contracts";
import { scrubCoworkOutput } from "@alstead/shared/agentAttribution";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";

export type TranscriptExportFormat = "markdown" | "json";

export interface TranscriptExportMetadata {
  readonly threadId: string;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly provider: string;
  readonly model: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly branch: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly exportedAt: string;
  readonly historyComplete: boolean;
}

export interface TranscriptExportAttachment {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

export interface TranscriptExportMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runId: string | null;
  readonly text: string;
  readonly attachments?: ReadonlyArray<TranscriptExportAttachment>;
}

export interface TranscriptExportWorkItem {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: string;
  readonly runId: string | null;
  readonly summary?: string;
  readonly command?: string;
  readonly exitCode?: number;
  readonly changedFiles?: ReadonlyArray<string>;
}

export interface TranscriptExportPlan {
  readonly id: string;
  readonly status: string;
  readonly createdAt: string;
  readonly runId: string | null;
  readonly markdown: string;
}

export interface TranscriptExportDocument {
  readonly schemaVersion: 1;
  readonly metadata: TranscriptExportMetadata;
  readonly messages: ReadonlyArray<TranscriptExportMessage>;
  readonly workLog: ReadonlyArray<TranscriptExportWorkItem>;
  readonly plans: ReadonlyArray<TranscriptExportPlan>;
}

export interface BuildTranscriptExportInput {
  readonly thread: Pick<
    EnvironmentThreadShell,
    | "id"
    | "title"
    | "providerInstanceId"
    | "modelSelection"
    | "runtimeMode"
    | "interactionMode"
    | "branch"
    | "createdAt"
    | "updatedAt"
  >;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly projectTitle?: string | null | undefined;
  readonly hasMoreHistory?: boolean | undefined;
  readonly exportedAt?: string | undefined;
}

const URL_CREDENTIALS_RE = /(https?:\/\/)([^/\s:@]+):([^@\s/]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access_token|auth_token|api_key|apikey|secret|password|sig|signature|x-amz-signature|x-amz-security-token)=)([^&\s#"'`<>]+)/gi;
const INLINE_BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const INLINE_API_KEY_HEADER_RE = /(\bx-api-key\s*[:=]\s*["']?)([^\s"',;}\])]{8,})/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b/g;
const KNOWN_ENV_SECRET_RE =
  /(\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|NPM_TOKEN|ALSTEAD_[A-Z_]*TOKEN)\s*[:=]\s*["']?)([^\s"',;}\])]{8,})/gi;

export function redactTranscriptSecrets(text: string): string {
  if (text.length === 0) return "";
  const urlAndHeaderRedacted = text
    .replace(URL_CREDENTIALS_RE, "$1[redacted]@")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[redacted]")
    .replace(INLINE_BEARER_TOKEN_RE, "$1[redacted]")
    .replace(INLINE_API_KEY_HEADER_RE, "$1[redacted]")
    .replace(KNOWN_ENV_SECRET_RE, "$1[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]");
  return scrubCoworkOutput(urlAndHeaderRedacted, { includeBuiltInDictionary: false }).text;
}

const WINDOWS_RESERVED_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function buildTranscriptFilename(title: string, format: TranscriptExportFormat): string {
  const cleaned = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  const nonEmpty = cleaned.length > 0 ? cleaned : "thread-transcript";
  const base = WINDOWS_RESERVED_DEVICE_STEM_RE.test(nonEmpty) ? `thread-${nonEmpty}` : nonEmpty;
  return `${base}.${format === "markdown" ? "md" : "json"}`;
}

function sanitizeAttachment(attachment: ChatAttachment): TranscriptExportAttachment {
  const rawName =
    "name" in attachment && typeof attachment.name === "string" ? attachment.name : attachment.id;
  const mimeType =
    "mimeType" in attachment && typeof attachment.mimeType === "string"
      ? attachment.mimeType
      : undefined;
  const sizeBytes =
    "sizeBytes" in attachment && typeof attachment.sizeBytes === "number"
      ? attachment.sizeBytes
      : undefined;
  return {
    id: attachment.id,
    type: attachment.type,
    name: redactTranscriptSecrets(rawName),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

function formatUtcIso(value: DateTime.Utc | null | undefined, fallback: string): string {
  return value === null || value === undefined ? fallback : DateTime.formatIso(value);
}

function summarizeWorkItem(
  item: OrchestrationV2TurnItem,
  createdAt: string,
): TranscriptExportWorkItem | null {
  const base = {
    id: item.id,
    kind: item.type,
    status: item.status,
    createdAt,
    runId: item.runId,
  } as const;
  const explicitTitle = item.title?.trim() ? redactTranscriptSecrets(item.title.trim()) : null;

  switch (item.type) {
    case "reasoning": {
      const trimmed = item.text.trim();
      if (!trimmed) return null;
      return {
        ...base,
        title: explicitTitle ?? "Reasoning",
        summary: redactTranscriptSecrets(trimmed),
      };
    }
    case "command_execution":
      return {
        ...base,
        title: explicitTitle ?? "Ran command",
        command: redactTranscriptSecrets(item.input),
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        ...(item.output?.trim()
          ? { summary: redactTranscriptSecrets(item.output.trim().slice(0, 2_000)) }
          : {}),
      };
    case "file_change": {
      const changedFiles = item.changes?.map((change) => redactTranscriptSecrets(change.path)) ?? [
        redactTranscriptSecrets(item.fileName),
      ];
      return {
        ...base,
        title:
          explicitTitle ??
          (changedFiles.length > 1
            ? `Changed ${changedFiles.length} files`
            : `Changed ${changedFiles[0] ?? "file"}`),
        changedFiles,
      };
    }
    case "file_search":
      return {
        ...base,
        title: explicitTitle ?? "Searched files",
        ...(item.pattern ? { summary: redactTranscriptSecrets(item.pattern) } : {}),
      };
    case "web_search":
      return {
        ...base,
        title: explicitTitle ?? "Searched the web",
        ...(item.patterns?.length
          ? { summary: redactTranscriptSecrets(item.patterns.join(", ")) }
          : {}),
      };
    case "dynamic_tool":
      return {
        ...base,
        title: explicitTitle ?? redactTranscriptSecrets(item.toolName ?? "Tool call"),
        ...(item.viewedImagePath ? { summary: redactTranscriptSecrets(item.viewedImagePath) } : {}),
      };
    case "todo_list":
      return {
        ...base,
        title: explicitTitle ?? "Task list",
        summary: item.steps
          .map((step) => `[${step.status}] ${redactTranscriptSecrets(step.text)}`)
          .join("; "),
      };
    case "compaction":
      return {
        ...base,
        title: explicitTitle ?? "Context compacted",
        ...(item.summary ? { summary: redactTranscriptSecrets(item.summary) } : {}),
      };
    case "approval_request":
      return {
        ...base,
        title: explicitTitle ?? "Approval requested",
        ...(item.prompt ? { summary: redactTranscriptSecrets(item.prompt) } : {}),
      };
    case "user_input_request": {
      const summary = item.questionAnswer
        ? "Questions answered"
        : item.questions.map((q) => redactTranscriptSecrets(q.question)).join("; ");
      return {
        ...base,
        title: explicitTitle ?? "Input requested",
        ...(summary ? { summary } : {}),
      };
    }
    case "secret_request":
      // Never serialize any secret payload; export only the label & resolution status.
      return {
        ...base,
        title: explicitTitle ?? `Secret requested (${redactTranscriptSecrets(item.label)})`,
        summary: `Status: ${item.secretStatus}`,
      };
    case "error":
      return {
        ...base,
        title:
          explicitTitle ??
          (item.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error"),
        summary: redactTranscriptSecrets(item.failure.message),
      };
    case "system_notice":
    case "run_interrupt_request":
    case "run_interrupt_result":
      return {
        ...base,
        title: explicitTitle ?? item.type.replaceAll("_", " "),
        summary: redactTranscriptSecrets(item.message),
      };
    case "notification":
      return {
        ...base,
        title: explicitTitle ?? redactTranscriptSecrets(item.summary),
        ...(item.detail ? { summary: redactTranscriptSecrets(item.detail) } : {}),
      };
    case "handoff":
      return {
        ...base,
        title: explicitTitle ?? `Context handoff (${item.strategy})`,
        ...(item.summary ? { summary: redactTranscriptSecrets(item.summary) } : {}),
      };
    case "subagent":
      return {
        ...base,
        title: explicitTitle ?? `Subagent (${item.origin})`,
        ...(item.result
          ? { summary: redactTranscriptSecrets(item.result) }
          : item.progress
            ? { summary: redactTranscriptSecrets(item.progress) }
            : {}),
      };
    case "fork":
    case "thread_created":
    case "checkpoint":
      return {
        ...base,
        title: explicitTitle ?? item.type.replaceAll("_", " "),
        ...(item.type === "checkpoint"
          ? { changedFiles: item.files.map((file) => redactTranscriptSecrets(file.path)) }
          : {}),
      };
    case "user_message":
    case "assistant_message":
    case "proposed_plan":
      return null;
    default:
      return {
        ...base,
        title: explicitTitle ?? "Activity",
      };
  }
}

export function buildTranscriptExportDocument(
  input: BuildTranscriptExportInput,
): TranscriptExportDocument {
  const { thread, projection } = input;
  const exportedAt = input.exportedAt ?? new Date().toISOString();
  const title = redactTranscriptSecrets(projection?.thread.title ?? thread.title);
  const branch = projection?.thread.branch ?? thread.branch;
  const modelSelection = projection?.thread.modelSelection ?? thread.modelSelection;
  const provider = projection?.thread.providerInstanceId ?? thread.providerInstanceId;
  const runtimeMode = projection?.thread.runtimeMode ?? thread.runtimeMode;
  const interactionMode = projection?.thread.interactionMode ?? thread.interactionMode;
  const createdAt = projection
    ? formatUtcIso(projection.thread.createdAt, thread.createdAt)
    : thread.createdAt;
  const updatedAt = projection
    ? formatUtcIso(projection.thread.updatedAt, thread.updatedAt)
    : thread.updatedAt;

  const metadata: TranscriptExportMetadata = {
    threadId: thread.id,
    title,
    projectTitle:
      input.projectTitle !== undefined && input.projectTitle !== null
        ? redactTranscriptSecrets(input.projectTitle)
        : null,
    provider,
    model: modelSelection.model,
    runtimeMode,
    interactionMode,
    branch: branch !== null ? redactTranscriptSecrets(branch) : null,
    createdAt,
    updatedAt,
    exportedAt,
    historyComplete: projection !== null && input.hasMoreHistory !== true,
  };

  const messages: TranscriptExportMessage[] = [];
  const workLog: TranscriptExportWorkItem[] = [];
  const plans: TranscriptExportPlan[] = [];

  if (projection !== null) {
    const planStatusById = new Map(projection.plans.map((plan) => [plan.id, plan.status] as const));
    const seenMessageIds = new Set<string>();
    const seenPlanIds = new Set<string>();

    for (const row of projection.visibleTurnItems) {
      const { item } = row;
      const itemCreatedAt = formatUtcIso(item.startedAt ?? item.updatedAt, updatedAt);
      const itemUpdatedAt = formatUtcIso(item.updatedAt, itemCreatedAt);

      if (item.type === "user_message" || item.type === "assistant_message") {
        seenMessageIds.add(item.messageId);
        const attachments = (item.attachments ?? []).map(sanitizeAttachment);
        messages.push({
          id: item.messageId,
          role: item.type === "user_message" ? "user" : "assistant",
          createdAt: itemCreatedAt,
          updatedAt: itemUpdatedAt,
          runId: item.runId,
          text: redactTranscriptSecrets(item.text),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        continue;
      }

      if (item.type === "proposed_plan") {
        seenPlanIds.add(item.planId);
        plans.push({
          id: item.planId,
          status: planStatusById.get(item.planId) ?? "active",
          createdAt: itemCreatedAt,
          runId: item.runId,
          markdown: redactTranscriptSecrets(item.markdown),
        });
        continue;
      }

      const workItem = summarizeWorkItem(item, itemCreatedAt);
      if (workItem !== null) {
        workLog.push(workItem);
      }
    }

    for (const msg of projection.messages) {
      if (seenMessageIds.has(msg.id)) continue;
      seenMessageIds.add(msg.id);
      const attachments = msg.attachments.map(sanitizeAttachment);
      messages.push({
        id: msg.id,
        role: msg.role,
        createdAt: formatUtcIso(msg.createdAt, updatedAt),
        updatedAt: formatUtcIso(msg.updatedAt, updatedAt),
        runId: msg.runId,
        text: redactTranscriptSecrets(msg.text),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }

    for (const plan of projection.plans) {
      if (plan.kind !== "proposed_plan" || seenPlanIds.has(plan.id)) continue;
      seenPlanIds.add(plan.id);
      plans.push({
        id: plan.id,
        status: plan.status,
        createdAt: updatedAt,
        runId: plan.runId,
        markdown: redactTranscriptSecrets(plan.markdown),
      });
    }
  }

  return {
    schemaVersion: 1,
    metadata,
    messages,
    workLog,
    plans,
  };
}

function roleHeading(role: TranscriptExportMessage["role"]): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "system":
      return "System";
  }
}

export function formatTranscriptAsMarkdown(doc: TranscriptExportDocument): string {
  const { metadata, messages, workLog, plans } = doc;
  const headingTitle = metadata.title.trim() || "Untitled Thread";
  const lines: string[] = [
    `# ${headingTitle}`,
    "",
    `- **Thread ID:** \`${metadata.threadId}\``,
    ...(metadata.projectTitle ? [`- **Project:** ${metadata.projectTitle}`] : []),
    `- **Provider:** \`${metadata.provider}\``,
    `- **Model:** \`${metadata.model}\``,
    `- **Runtime Mode:** \`${metadata.runtimeMode}\``,
    `- **Interaction Mode:** \`${metadata.interactionMode}\``,
    ...(metadata.branch ? [`- **Branch:** \`${metadata.branch}\``] : []),
    `- **Created:** ${metadata.createdAt}`,
    `- **Updated:** ${metadata.updatedAt}`,
    `- **Exported:** ${metadata.exportedAt}`,
    ...(metadata.historyComplete
      ? []
      : [`- **Note:** Partial history snapshot (earlier turns not loaded locally).`]),
    "",
    "## Messages",
    "",
  ];

  if (messages.length === 0) {
    lines.push("_No messages recorded._", "");
  } else {
    for (const msg of messages) {
      lines.push(`### ${roleHeading(msg.role)} (${msg.createdAt})`, "");
      if (msg.text.trim().length > 0) {
        lines.push(msg.text.trimEnd(), "");
      }
      if (msg.attachments && msg.attachments.length > 0) {
        lines.push("**Attachments:**");
        for (const attachment of msg.attachments) {
          const meta = [attachment.type, attachment.mimeType]
            .filter((part): part is string => Boolean(part))
            .join(", ");
          lines.push(`- ${attachment.name}${meta ? ` (${meta})` : ""}`);
        }
        lines.push("");
      }
    }
  }

  if (plans.length > 0) {
    lines.push("## Proposed Plans", "");
    for (const plan of plans) {
      lines.push(`### Plan \`${plan.id}\` (${plan.status})`, "", plan.markdown.trimEnd(), "");
    }
  }

  if (workLog.length > 0) {
    lines.push("## Work Log", "");
    for (const item of workLog) {
      const header = `- **${item.title}** (\`${item.kind}\`, \`${item.status}\`, ${item.createdAt})`;
      lines.push(header);
      if (item.command) {
        lines.push(`  - Command: \`${item.command.replace(/\r?\n+/g, " ").trim()}\``);
      }
      if (item.exitCode !== undefined) {
        lines.push(`  - Exit code: ${item.exitCode}`);
      }
      if (item.changedFiles && item.changedFiles.length > 0) {
        lines.push(`  - Files: ${item.changedFiles.map((file) => `\`${file}\``).join(", ")}`);
      }
      if (item.summary) {
        lines.push(`  - ${item.summary.replace(/\r?\n+/g, " ").trim()}`);
      }
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function formatTranscriptAsJson(doc: TranscriptExportDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function downloadTranscriptFile(
  filename: string,
  contents: string,
  format: TranscriptExportFormat,
): void {
  const mimeType =
    format === "markdown" ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8";
  const blob = new Blob([contents], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  globalThis.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

export async function resolveThreadProjectionForExport(
  threadRef: ScopedThreadRef,
  timeoutMs = 3_000,
): Promise<{
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly hasMoreHistory: boolean;
}> {
  const stateAtom = environmentThreadDetails.stateAtom(threadRef);
  const readCurrent = () => appAtomRegistry.get(stateAtom);
  const current = readCurrent();
  if (Option.isSome(current.data)) {
    return {
      projection: current.data.value,
      hasMoreHistory: current.history.hasMoreHistory,
    };
  }
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: stateAtom,
    predicate: (state) =>
      Option.isSome(state.data) || state.status === "deleted" || Option.isSome(state.error),
    timeoutMs,
  });
  const loaded = readCurrent();
  return {
    projection: Option.getOrNull(loaded.data),
    hasMoreHistory: loaded.history.hasMoreHistory,
  };
}

export function exportThreadTranscript(
  input: BuildTranscriptExportInput & { readonly format: TranscriptExportFormat },
): { readonly filename: string; readonly document: TranscriptExportDocument } {
  const document = buildTranscriptExportDocument(input);
  const filename = buildTranscriptFilename(document.metadata.title, input.format);
  const contents =
    input.format === "markdown"
      ? formatTranscriptAsMarkdown(document)
      : formatTranscriptAsJson(document);
  downloadTranscriptFile(filename, contents, input.format);
  return { filename, document };
}
