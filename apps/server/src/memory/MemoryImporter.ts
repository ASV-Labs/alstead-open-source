// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  type MemoryCategory,
  MemoryHubError,
  type MemoryHubPreviewImportInput,
  type MemoryImportCandidate,
  type MemoryImportFormat,
  type MemoryImportPreview,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  hasGitMetadataInPath,
  makeSensitiveHostPathChecker,
} from "../workspace/sensitiveHostPaths.ts";
import { openZipArchive } from "../zipArchive.ts";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTrimmedNonEmpty = Schema.decodeUnknownSync(TrimmedNonEmptyString);
const decodeNonNegativeInt = Schema.decodeUnknownSync(NonNegativeInt);

export const MAX_IMPORT_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_IMPORT_JSON_BYTES = 32 * 1024 * 1024;
export const MAX_IMPORT_ZIP_ENTRIES = 2_000;
export const MAX_IMPORT_CANDIDATES = 32;

const MAX_CANDIDATE_CONTENT_CHARS = 360;
const MAX_CANDIDATE_TITLE_CHARS = 80;

interface ExtractedConversation {
  readonly title: string;
  readonly messages: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function truncateClean(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function makeTitleFromSentence(sentence: string, fallback: string): string {
  const cleaned = sentence
    .replace(
      /^(?:i am|i'm|my name is|i work as|i prefer|please always|always|never|i live in|we use|i use)\s+/i,
      "",
    )
    .replace(/[^\w\s./+-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(" ").filter(Boolean).slice(0, 6);
  if (words.length === 0) return fallback;
  const raw = words.join(" ");
  const titled = raw.charAt(0).toUpperCase() + raw.slice(1);
  return truncateClean(titled, MAX_CANDIDATE_TITLE_CHARS);
}

/**
 * Validates a zip entry name against zip-slip, backslashes, leading slashes,
 * NUL bytes, and Unix symlink external attributes.
 */
export function isSafeZipEntryName(fileName: string): boolean {
  if (fileName.length === 0 || fileName.includes("\0") || fileName.includes("\\")) {
    return false;
  }
  if (fileName.startsWith("/")) {
    return false;
  }
  const segments = fileName.split("/");
  return !segments.some((segment) => segment === "..");
}

function isZipEntrySymlink(externalFileAttributes: number): boolean {
  const unixMode = (externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

function isConversationsJsonEntry(fileName: string): boolean {
  const normalized = fileName.replace(/^\.\//, "");
  return normalized === "conversations.json" || /^[^/]+\/conversations\.json$/.test(normalized);
}

const readValidatedFileContent = Effect.fn("MemoryImporter.readValidatedFileContent")(
  function* (input: { readonly filePath: string; readonly format: MemoryImportFormat }) {
    if (input.filePath.includes("\0") || hasGitMetadataInPath(input.filePath)) {
      return yield* new MemoryHubError({
        code: "invalid_import_path",
        message: "Import file path is not allowed.",
      });
    }
    const pathService = yield* Path.Path;
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const { isSensitiveHostPath } = makeSensitiveHostPathChecker({
      path: pathService,
      serverConfigOption,
    });

    if (yield* isSensitiveHostPath(input.filePath)) {
      return yield* new MemoryHubError({
        code: "invalid_import_path",
        message: "Cannot import from a sensitive host path.",
      });
    }

    const lstat = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(input.filePath),
      catch: (cause) =>
        new MemoryHubError({
          code: "import_file_not_found",
          message: `Could not inspect import file: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return yield* new MemoryHubError({
        code: "invalid_import_path",
        message: "Import path must be a regular, non-symlink file.",
      });
    }

    const realPath = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(input.filePath),
      catch: (cause) =>
        new MemoryHubError({
          code: "invalid_import_path",
          message: `Could not resolve import file path: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (hasGitMetadataInPath(realPath) || (yield* isSensitiveHostPath(realPath))) {
      return yield* new MemoryHubError({
        code: "invalid_import_path",
        message: "Resolved import path points to a protected location.",
      });
    }

    const isZip = realPath.toLowerCase().endsWith(".zip");
    const sizeCap = isZip ? MAX_IMPORT_ARCHIVE_BYTES : MAX_IMPORT_JSON_BYTES;
    if (lstat.size > sizeCap) {
      return yield* new MemoryHubError({
        code: "import_file_too_large",
        message: `Import file exceeds the ${Math.round(sizeCap / (1024 * 1024))} MiB limit.`,
      });
    }

    if (!isZip) {
      return yield* Effect.tryPromise({
        try: () => NodeFSP.readFile(realPath, "utf8"),
        catch: (cause) =>
          new MemoryHubError({
            code: "import_read_failed",
            message: `Failed to read import file: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    }

    if (input.format !== "chatgpt") {
      return yield* new MemoryHubError({
        code: "unsupported_archive_format",
        message: "ZIP archive imports are only supported for ChatGPT exports.",
      });
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const archive = yield* openZipArchive(
          realPath,
          (detail) => new MemoryHubError({ code: "invalid_zip_archive", message: detail }),
        );
        if (archive.entryCount > MAX_IMPORT_ZIP_ENTRIES) {
          return yield* new MemoryHubError({
            code: "zip_entry_limit_exceeded",
            message: `Archive exceeds the ${MAX_IMPORT_ZIP_ENTRIES} entry limit.`,
          });
        }

        let seenEntries = 0;
        let totalUncompressedBytes = 0;
        let conversationsText: string | null = null;

        while (true) {
          const entry = yield* archive.next;
          if (entry === null) break;
          seenEntries += 1;
          if (seenEntries > MAX_IMPORT_ZIP_ENTRIES) {
            return yield* new MemoryHubError({
              code: "zip_entry_limit_exceeded",
              message: `Archive exceeds the ${MAX_IMPORT_ZIP_ENTRIES} entry limit.`,
            });
          }
          if (
            !isSafeZipEntryName(entry.fileName) ||
            isZipEntrySymlink(entry.externalFileAttributes)
          ) {
            return yield* new MemoryHubError({
              code: "unsafe_zip_entry",
              message: `Archive contains unsafe entry "${entry.fileName}".`,
            });
          }
          if (entry.uncompressedSize > MAX_IMPORT_JSON_BYTES) {
            return yield* new MemoryHubError({
              code: "zip_entry_too_large",
              message: `Archive entry "${entry.fileName}" exceeds uncompressed size cap.`,
            });
          }
          totalUncompressedBytes += entry.uncompressedSize;
          if (totalUncompressedBytes > MAX_IMPORT_ARCHIVE_BYTES) {
            return yield* new MemoryHubError({
              code: "zip_total_size_exceeded",
              message: "Archive total uncompressed size exceeds 64 MiB limit.",
            });
          }

          if (!entry.fileName.endsWith("/") && isConversationsJsonEntry(entry.fileName)) {
            const readable = yield* archive.streamEntry(entry);
            const chunks: Buffer[] = [];
            let byteCount = 0;
            yield* Effect.tryPromise({
              try: () =>
                new Promise<void>((resolve, reject) => {
                  readable.on("data", (chunk: Buffer | string) => {
                    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                    byteCount += buf.length;
                    if (byteCount > MAX_IMPORT_JSON_BYTES) {
                      readable.destroy();
                      reject(new Error("conversations.json exceeded uncompressed size cap."));
                      return;
                    }
                    chunks.push(buf);
                  });
                  readable.on("end", () => resolve());
                  readable.on("error", (err) => reject(err));
                }),
              catch: (cause) =>
                new MemoryHubError({
                  code: "zip_read_failed",
                  message: `Failed reading conversations.json from archive: ${cause instanceof Error ? cause.message : String(cause)}`,
                }),
            });
            conversationsText = Buffer.concat(chunks).toString("utf8");
            break;
          }
        }

        if (conversationsText === null) {
          return yield* new MemoryHubError({
            code: "conversations_json_missing",
            message: "No conversations.json file was found in the ChatGPT export archive.",
          });
        }
        return conversationsText;
      }),
    );
  },
);

function parseChatGptConversations(parsed: unknown): ReadonlyArray<ExtractedConversation> {
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.conversations)
      ? parsed.conversations
      : null;
  if (list === null) return [];

  const conversations: ExtractedConversation[] = [];
  for (const rawConv of list) {
    if (!isRecord(rawConv)) continue;
    const title =
      typeof rawConv.title === "string" && rawConv.title.trim().length > 0
        ? rawConv.title.trim()
        : "Untitled ChatGPT conversation";
    const messages: string[] = [];

    if (isRecord(rawConv.mapping)) {
      for (const node of Object.values(rawConv.mapping)) {
        if (!isRecord(node) || !isRecord(node.message)) continue;
        const msg = node.message;
        const role =
          isRecord(msg.author) && typeof msg.author.role === "string" ? msg.author.role : "";
        if (role !== "user") continue;
        if (isRecord(msg.content) && Array.isArray(msg.content.parts)) {
          const textParts = msg.content.parts.filter(
            (part): part is string => typeof part === "string",
          );
          const joined = textParts.join("\n").trim();
          if (joined.length > 0) messages.push(joined);
        } else if (isRecord(msg.content) && typeof msg.content.text === "string") {
          const trimmed = msg.content.text.trim();
          if (trimmed.length > 0) messages.push(trimmed);
        }
      }
    } else if (Array.isArray(rawConv.messages)) {
      for (const msg of rawConv.messages) {
        if (!isRecord(msg)) continue;
        if (
          msg.role === "user" &&
          typeof msg.content === "string" &&
          msg.content.trim().length > 0
        ) {
          messages.push(msg.content.trim());
        }
      }
    }

    if (messages.length > 0 || title !== "Untitled ChatGPT conversation") {
      conversations.push({ title, messages });
    }
  }
  return conversations;
}

function parseClaudeConversations(parsed: unknown): ReadonlyArray<ExtractedConversation> {
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.conversations)
      ? parsed.conversations
      : null;
  if (list === null) return [];

  const conversations: ExtractedConversation[] = [];
  for (const rawConv of list) {
    if (!isRecord(rawConv)) continue;
    const title =
      typeof rawConv.name === "string" && rawConv.name.trim().length > 0
        ? rawConv.name.trim()
        : typeof rawConv.title === "string" && rawConv.title.trim().length > 0
          ? rawConv.title.trim()
          : "Untitled Claude conversation";
    const messages: string[] = [];

    if (typeof rawConv.summary === "string" && rawConv.summary.trim().length > 0) {
      messages.push(rawConv.summary.trim());
    }

    const rawMessages = Array.isArray(rawConv.chat_messages)
      ? rawConv.chat_messages
      : Array.isArray(rawConv.messages)
        ? rawConv.messages
        : [];
    for (const msg of rawMessages) {
      if (!isRecord(msg)) continue;
      const sender =
        typeof msg.sender === "string" ? msg.sender : typeof msg.role === "string" ? msg.role : "";
      if (sender !== "human" && sender !== "user") continue;
      if (typeof msg.text === "string" && msg.text.trim().length > 0) {
        messages.push(msg.text.trim());
        continue;
      }
      if (typeof msg.content === "string" && msg.content.trim().length > 0) {
        messages.push(msg.content.trim());
        continue;
      }
      if (Array.isArray(msg.content)) {
        const parts = msg.content
          .filter((block): block is Record<string, unknown> => isRecord(block))
          .map((block) => (typeof block.text === "string" ? block.text.trim() : ""))
          .filter((text) => text.length > 0);
        if (parts.length > 0) messages.push(parts.join("\n"));
      }
    }

    if (messages.length > 0 || title !== "Untitled Claude conversation") {
      conversations.push({ title, messages });
    }
  }
  return conversations;
}

function parseTextSummary(rawText: string): ReadonlyArray<ExtractedConversation> {
  const blocks = rawText
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  if (blocks.length === 0) return [];
  return [
    {
      title: "Pasted notes",
      messages: blocks,
    },
  ];
}

interface SignalRule {
  readonly category: MemoryCategory;
  readonly pattern: RegExp;
  readonly fallbackTitle: string;
}

const SIGNAL_RULES: ReadonlyArray<SignalRule> = [
  {
    category: "identity",
    pattern:
      /\b(?:i am|i'm|my name is|based in|i live in|i specialize in|my role is|my background is)\b/i,
    fallbackTitle: "Personal identity",
  },
  {
    category: "preferences",
    pattern:
      /\b(?:i prefer|please always|always use|never use|don't use|do not use|keep responses|my style is|format as|i like concise|prefer terse|avoid)\b/i,
    fallbackTitle: "Style preference",
  },
  {
    category: "people",
    pattern:
      /\b(?:my (?:manager|cofounder|co-founder|partner|wife|husband|teammate|colleague|lead)|works? with|collaborate with|reporting to)\b/i,
    fallbackTitle: "Key person",
  },
  {
    category: "work",
    pattern:
      /\b(?:i work at|(?:i am|i'm|we are|we're) building|working on|our (?:app|product|repo|codebase|stack|team)|my project|we use|our stack|tech stack)\b/i,
    fallbackTitle: "Current work",
  },
];

function extractCandidates(
  conversations: ReadonlyArray<ExtractedConversation>,
  format: MemoryImportFormat,
): ReadonlyArray<MemoryImportCandidate> {
  const candidates: MemoryImportCandidate[] = [];
  const seenKeys = new Set<string>();
  const sourceLabel =
    format === "chatgpt" ? "ChatGPT" : format === "claude" ? "Claude" : "pasted summary";

  const addCandidate = (
    category: MemoryCategory,
    title: string,
    content: string,
    rationale: string,
  ) => {
    if (candidates.length >= MAX_IMPORT_CANDIDATES) return;
    const normalizedContent = truncateClean(content, MAX_CANDIDATE_CONTENT_CHARS);
    if (normalizedContent.length < 12) return;
    const dedupeKey = `${category}:${normalizedContent.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    candidates.push({
      tempId: decodeTrimmedNonEmpty(
        `cand_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      ),
      category,
      title: decodeTrimmedNonEmpty(truncateClean(title, MAX_CANDIDATE_TITLE_CHARS)),
      content: normalizedContent,
      rationale,
    });
  };

  for (const conv of conversations) {
    for (const msg of conv.messages) {
      const sentences = msg
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 14 && s.length <= 500);
      for (const sentence of sentences) {
        if (candidates.length >= MAX_IMPORT_CANDIDATES) break;
        for (const rule of SIGNAL_RULES) {
          if (rule.pattern.test(sentence)) {
            addCandidate(
              rule.category,
              makeTitleFromSentence(sentence, rule.fallbackTitle),
              sentence,
              `Detected ${rule.category} signal in ${sourceLabel} (${conv.title}).`,
            );
            break;
          }
        }
      }
      if (candidates.length >= MAX_IMPORT_CANDIDATES) break;
    }

    if (
      candidates.length < MAX_IMPORT_CANDIDATES &&
      format !== "text" &&
      conv.title !== "Untitled ChatGPT conversation" &&
      conv.title !== "Untitled Claude conversation" &&
      conv.messages.length >= 2
    ) {
      addCandidate(
        "work",
        conv.title,
        `Recurring conversation topic: ${conv.title} (${conv.messages.length} user turns).`,
        `Conversation topic from ${sourceLabel} history.`,
      );
    }
  }

  return candidates;
}

export const previewImport = Effect.fn("MemoryImporter.previewImport")(function* (
  input: MemoryHubPreviewImportInput,
) {
  let rawText = input.rawContent?.trim() ?? "";
  if (input.filePath !== undefined) {
    rawText = yield* readValidatedFileContent({
      filePath: input.filePath,
      format: input.format,
    });
  }

  if (rawText.trim().length === 0) {
    return yield* new MemoryHubError({
      code: "empty_import",
      message: "Provide a file or pasted conversation text to preview memories.",
    });
  }

  let conversations: ReadonlyArray<ExtractedConversation>;
  if (input.format === "text") {
    conversations = parseTextSummary(rawText);
  } else {
    const parsed = yield* decodeUnknownJson(rawText).pipe(
      Effect.mapError(
        () =>
          new MemoryHubError({
            code: "invalid_import_json",
            message: `Could not parse ${input.format} export as JSON.`,
          }),
      ),
    );
    conversations =
      input.format === "chatgpt"
        ? parseChatGptConversations(parsed)
        : parseClaudeConversations(parsed);
    if (conversations.length === 0) {
      return yield* new MemoryHubError({
        code: "unrecognized_export_structure",
        message: `No conversations found in the ${input.format} export payload.`,
      });
    }
  }

  const candidates = extractCandidates(conversations, input.format);
  return {
    importId: decodeTrimmedNonEmpty(
      `imp_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
    ),
    format: input.format,
    conversationCount: decodeNonNegativeInt(conversations.length),
    candidates,
  } satisfies MemoryImportPreview;
});
