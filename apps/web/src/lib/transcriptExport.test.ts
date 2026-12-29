// @vitest-environment jsdom
import {
  MessageId,
  PlanId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import {
  buildTranscriptExportDocument,
  buildTranscriptFilename,
  exportThreadTranscript,
  formatTranscriptAsJson,
  formatTranscriptAsMarkdown,
  redactTranscriptSecrets,
} from "./transcriptExport";

const NOW = DateTime.makeUnsafe("2026-12-29T18:00:00.000Z");

function projected(
  item: OrchestrationV2TurnItem,
  position: number,
  projection = makeThreadProjectionFixture(),
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: projection.thread.id,
    sourceItemId: item.id,
    item,
  };
}

function makeRichTranscriptFixture() {
  const projection = makeThreadProjectionFixture();
  const thread = makeThreadFixture({
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: "Fix auth & rate limit handling",
    branch: "feat/rate-limit",
    runtimeMode: "approval-required",
    interactionMode: "default",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
  });
  const runId = RunId.make("run-1");
  const baseFields = {
    threadId: projection.thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  } as const;

  const items: OrchestrationV2TurnItem[] = [
    {
      ...baseFields,
      id: TurnItemId.make("item-user-1"),
      ordinal: 0,
      status: "completed",
      title: null,
      type: "user_message",
      messageId: MessageId.make("msg-1"),
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      text: `Check why https://alice:${["s3cr3t", "Pass"].join("")}@api.example.com/v1?token=${["tok", "live", "1234567890"].join("_")} fails with 429.`,
      context: undefined,
      attachments: [
        {
          id: "att-1",
          type: "file",
          name: "error.log",
          mimeType: "text/plain",
          sizeBytes: 256,
        },
      ],
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-cmd-1"),
      ordinal: 1,
      status: "completed",
      title: "Run tests",
      type: "command_execution",
      input: "Authorization: Bearer super_secret_bearer_token_987654 pnpm test",
      output: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456\n3 passed",
      exitCode: 0,
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-secret-1"),
      ordinal: 2,
      status: "completed",
      title: null,
      type: "secret_request",
      label: "DEPLOY_KEY",
      reason: "Needed for deploy",
      secretStatus: "saved",
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-file-1"),
      ordinal: 3,
      status: "completed",
      title: null,
      type: "file_change",
      fileName: "src/auth.ts",
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-plan-1"),
      ordinal: 4,
      status: "completed",
      title: null,
      type: "proposed_plan",
      planId: PlanId.make("plan-1"),
      markdown: "# Plan\n1. Add retry with backoff.",
      streaming: false,
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-assistant-1"),
      ordinal: 5,
      status: "completed",
      title: null,
      type: "assistant_message",
      messageId: MessageId.make("msg-2"),
      text: "Updated `src/auth.ts` and verified tests pass.",
      streaming: false,
    },
    {
      ...baseFields,
      id: TurnItemId.make("item-req-1"),
      ordinal: 6,
      status: "completed",
      title: null,
      type: "user_input_request",
      requestId: RuntimeRequestId.make("req-1"),
      questions: [],
      questionAnswer: {
        requestId: RuntimeRequestId.make("req-1"),
        answers: { q1: "Yes" },
        attachmentsByQuestionId: {},
      },
    },
  ];

  const fullProjection = {
    ...projection,
    thread: {
      ...projection.thread,
      title: thread.title,
      branch: thread.branch,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      modelSelection: thread.modelSelection,
    },
    plans: [
      {
        id: PlanId.make("plan-1"),
        threadId: projection.thread.id,
        runId,
        nodeId: "node-1" as never,
        status: "completed" as const,
        kind: "proposed_plan" as const,
        markdown: "# Plan\n1. Add retry with backoff.",
      },
    ],
    visibleTurnItems: items.map((item, position) => projected(item, position, projection)),
  };

  return { thread, projection: fullProjection };
}

describe("transcriptExport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sanitizes filenames against traversal, forbidden characters, and empty titles", () => {
    expect(buildTranscriptFilename("Fix auth & API rate limits!", "markdown")).toBe(
      "fix-auth-api-rate-limits.md",
    );
    expect(buildTranscriptFilename("../../../etc/passwd", "json")).toBe("etc-passwd.json");
    expect(buildTranscriptFilename('foo\\bar:baz*?"<>|', "markdown")).toBe("foo-bar-baz.md");
    expect(buildTranscriptFilename("   !!!   ", "json")).toBe("thread-transcript.json");
    expect(buildTranscriptFilename("Café naïve résumé", "markdown")).toBe("cafe-naive-resume.md");
    expect(buildTranscriptFilename("CON", "markdown")).toBe("thread-con.md");
    expect(buildTranscriptFilename("lpt1", "json")).toBe("thread-lpt1.json");
    expect(buildTranscriptFilename("NUL", "markdown")).toBe("thread-nul.md");
  });

  it("renders '# Untitled Thread' in Markdown when title is whitespace-only", () => {
    const { thread, projection } = makeRichTranscriptFixture();
    const doc = buildTranscriptExportDocument({
      thread: { ...thread, title: "   \t  " },
      projection: {
        ...projection,
        thread: { ...projection.thread, title: "   \t  " },
      },
      exportedAt: "2026-12-29T18:10:00.000Z",
    });

    const markdown = formatTranscriptAsMarkdown(doc);
    expect(markdown.split("\n")[0]).toBe("# Untitled Thread");
  });

  it("redacts URL credentials, query tokens, bearer headers, and API keys", () => {
    const input = [
      "https://user:my-secret-password@host.example.com/path?token=abc123456&api_key=xyz987654",
      "Authorization: Bearer tok_live_very_secret_value_123",
      "ghp_1234567890abcdefghijklmnopqrstuvwx",
      "normal line preserved",
    ].join("\n");

    const scrubbed = redactTranscriptSecrets(input);
    expect(scrubbed).not.toContain("my-secret-password");
    expect(scrubbed).not.toContain("abc123456");
    expect(scrubbed).not.toContain("xyz987654");
    expect(scrubbed).not.toContain("tok_live_very_secret_value_123");
    expect(scrubbed).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwx");
    expect(scrubbed).toContain("https://[redacted]@host.example.com/path");
    expect(scrubbed).toContain("normal line preserved");
  });

  it("builds deterministic Markdown and JSON transcripts with metadata, messages, plans, and work log while omitting secrets", () => {
    const { thread, projection } = makeRichTranscriptFixture();
    const doc = buildTranscriptExportDocument({
      thread,
      projection,
      projectTitle: "Alstead Workshop",
      exportedAt: "2026-12-29T18:10:00.000Z",
    });

    expect(doc.schemaVersion).toBe(1);
    expect(doc.metadata).toEqual({
      threadId: thread.id,
      title: "Fix auth & rate limit handling",
      projectTitle: "Alstead Workshop",
      provider: "codex",
      model: "gpt-5.4",
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: "feat/rate-limit",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      exportedAt: "2026-12-29T18:10:00.000Z",
      historyComplete: true,
    });
    expect(doc.messages).toHaveLength(2);
    expect(doc.messages[0]?.attachments).toEqual([
      {
        id: "att-1",
        type: "file",
        name: "error.log",
        mimeType: "text/plain",
        sizeBytes: 256,
      },
    ]);
    expect(doc.plans).toHaveLength(1);
    expect(doc.workLog.map((item) => item.kind)).toEqual([
      "command_execution",
      "secret_request",
      "file_change",
      "user_input_request",
    ]);

    const markdown = formatTranscriptAsMarkdown(doc);
    expect(markdown).toContain("# Fix auth & rate limit handling");
    expect(markdown).toContain("- **Provider:** `codex`");
    expect(markdown).toContain("- **Model:** `gpt-5.4`");
    expect(markdown).toContain("- **Runtime Mode:** `approval-required`");
    expect(markdown).toContain("## Messages");
    expect(markdown).toContain("## Proposed Plans");
    expect(markdown).toContain("## Work Log");
    expect(markdown).toContain("Changed src/auth.ts");
    expect(markdown).toContain("Files: `src/auth.ts`");

    const json = formatTranscriptAsJson(doc);
    const parsed = JSON.parse(json) as typeof doc;
    expect(parsed).toEqual(doc);

    const combined = `${markdown}\n${json}`;
    expect(combined).not.toContain("s3cr3tPass");
    expect(combined).not.toContain("tok_live_1234567890");
    expect(combined).not.toContain("super_secret_bearer_token_987654");
    expect(combined).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
    expect(combined).not.toContain("previewUrl");
  });

  it("triggers browser file download with sanitized filename and cleans up object URL", () => {
    const { thread, projection } = makeRichTranscriptFixture();
    const createObjectURL = vi.fn(() => "blob:mock-transcript");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    const clickedAnchors: Array<{ download: string; href: string }> = [];
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      const el = originalCreateElement(tagName);
      if (tagName === "a") {
        const anchor = el as HTMLAnchorElement;
        vi.spyOn(anchor, "click").mockImplementation(() => {
          clickedAnchors.push({ download: anchor.download, href: anchor.href });
        });
      }
      return el;
    });

    vi.useFakeTimers();
    try {
      const result = exportThreadTranscript({
        thread,
        projection,
        projectTitle: "Alstead Workshop",
        format: "markdown",
        exportedAt: "2026-12-29T18:10:00.000Z",
      });
      expect(result.filename).toBe("fix-auth-rate-limit-handling.md");
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickedAnchors).toEqual([
        {
          download: "fix-auth-rate-limit-handling.md",
          href: "blob:mock-transcript",
        },
      ]);
      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-transcript");
    } finally {
      vi.useRealTimers();
    }
  });
});
