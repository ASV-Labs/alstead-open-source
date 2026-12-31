// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  InferenceServerId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type UserInputAttachments,
} from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as MemoryHubService from "../memory/MemoryHubService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "./Orchestrator.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { dispatchCommand, launchThread, sendToThread } from "./ThreadMessageIntake.ts";

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(ServerSettings.layerTest()));

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: (command) => {
      captured.push(command);
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Stop after intake",
        }),
      );
    },
  });

const NOW = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");

const answeredRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly attachmentsByQuestionId: UserInputAttachments;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
        questionAnswer: {
          requestId: input.requestId,
          answers: {},
          attachmentsByQuestionId: input.attachmentsByQuestionId,
        },
      },
    },
  },
];

// The first attempt answered with text only: clients omit attachmentsByQuestionId
// entirely, so the recorded turn item resolves the request without a questionAnswer.
const textOnlyRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
      },
    },
  },
];

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": "${path}"`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("rolls back earlier question claims when a later pending upload is missing", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-q-fail");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const existingId = ChatAttachmentId.make("thread-q-fail-00000000-0000-4000-8000-000000000001");
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${existingId}.png`),
      new Uint8Array([9, 9, 9, 9]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-missing-pending"),
      threadId,
      requestId: RuntimeRequestId.make("request-missing-pending"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: existingId,
            name: "keep.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: ChatAttachmentId.make(createPendingAttachmentId()!),
            name: "gone.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("AttachmentClaimError");
    }
    expect(captured).toHaveLength(0);
    // The pending sources stay behind so the user can retry the response.
    expect(NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toEqual(
      Buffer.from([1, 2, 3]),
    );
    // The pre-existing thread attachment is retained; only the new copy is rolled back.
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-q-fail-"),
      ),
    ).toEqual([`${existingId}.png`]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("rolls back earlier question claims when attachment path preparation fails", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-missing-claimed"),
      threadId: ThreadId.make("thread-path-fail"),
      requestId: RuntimeRequestId.make("request-missing-claimed"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: ChatAttachmentId.make("thread-path-fail-00000000-0000-4000-8000-000000000099"),
            name: "missing.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("AttachmentClaimError");
    }
    expect(captured).toHaveLength(0);
    expect(NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-path-fail-"),
      ),
    ).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    // The response may have been accepted before the error, so the copy that
    // backs the answer's path stays for the provider to read.
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the command was already rejected", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    // A retry of a previously rejected command claims fresh copies, then the
    // orchestrator replays the rejection without touching them.
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-rejected"),
      threadId: ThreadId.make("thread-rejected"),
      requestId: RuntimeRequestId.make("request-rejected"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "rejected earlier",
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-rejected-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when dispatch replays an earlier accepted response", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-replay");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    // The first attempt was accepted but its response was lost. The retry's
    // dispatch replays the stored events, which reference the first claim's
    // attachment id — not this attempt's fresh copy.
    const earlierAttachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("thread-replay-00000000-0000-4000-8000-0000000000aa"),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`),
      new Uint8Array([4, 4, 4]),
    );
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-replay",
      attachmentsByQuestionId: { q: [earlierAttachment] },
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-replay"),
      threadId,
      requestId: RuntimeRequestId.make("request-replay"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    // The accepted copy from the first attempt is untouched; only the
    // retry's unreferenced copy is removed.
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-replay-"),
      ),
    ).toEqual([`${earlierAttachment.id}.png`]);
    expect(
      NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`)),
    ).toEqual(Buffer.from([4, 4, 4]));
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the recorded answer has no attachments", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-empty-answer");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    // The same command id was first answered without attachments; this
    // retry's copies are unreferenced by the recorded answer.
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-empty-answer",
      attachmentsByQuestionId: {},
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-empty"),
      threadId,
      requestId: RuntimeRequestId.make("request-empty-answer"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-empty-answer-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the recorded answer was text-only", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-text-only-answer");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    // The first attempt accepted a text-only response, so its recorded turn
    // item has no questionAnswer at all. The retried command id uploads an
    // attachment whose fresh copy is unreferenced by that answer.
    const storedEvents = textOnlyRespondEvents({
      threadId,
      requestId: "request-text-only",
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-text-only"),
      threadId,
      requestId: RuntimeRequestId.make("request-text-only"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-text-only-answer-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies referenced by a fresh recorded answer", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-fresh-answer");
    const firstId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const secondId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${firstId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${secondId}.png`),
      new Uint8Array([7, 7]),
    );
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-fresh"),
      threadId,
      requestId: RuntimeRequestId.make("request-fresh"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: firstId,
            name: "one.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: secondId,
            name: "two.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          // A fresh commit records exactly the attachments this attempt claimed.
          dispatch: (command) =>
            Effect.succeed({
              sequence: 1,
              storedEvents: answeredRespondEvents({
                threadId,
                requestId: "request-fresh",
                attachmentsByQuestionId:
                  command.type === "runtime-request.respond"
                    ? (command.attachmentsByQuestionId ?? {})
                    : {},
              }),
            }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-fresh-answer-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when preparation dies with a defect", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const poisoned = {
      get id(): string {
        throw new Error("poisoned");
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-defect"),
      threadId: ThreadId.make("thread-defect"),
      requestId: RuntimeRequestId.make("request-defect"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [poisoned] as never,
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.exit);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(0);
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-defect-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retried response re-claims the preserved pending uploads", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-retry");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const lateId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-retry"),
      threadId,
      requestId: RuntimeRequestId.make("request-retry"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: lateId,
            name: "late.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layerFailingDispatch(captured)),
      Effect.result,
    );
    expect(first._tag).toBe("Failure");
    expect(captured).toHaveLength(0);

    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${lateId}.png`),
      new Uint8Array([7, 7]),
    );
    const retry = yield* dispatchCommand(command).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (dispatched) => {
            captured.push(dispatched);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
      ),
      Effect.result,
    );
    expect(retry._tag).toBe("Success");
    const dispatched = captured[0]!;
    expect(dispatched.type).toBe("runtime-request.respond");
    if (dispatched.type !== "runtime-request.respond") return;
    for (const attachment of [
      ...(dispatched.attachmentsByQuestionId?.q1 ?? []),
      ...(dispatched.attachmentsByQuestionId?.q2 ?? []),
    ]) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(path).not.toBeNull();
      expect(NodeFS.existsSync(path!)).toBe(true);
    }
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-retry-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("applies the image budget across all questions before dispatch", () =>
  Effect.gen(function* () {
    const attachments = Array.from({ length: 5 }, (_, index) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(`existing-budget-${index}`),
      name: `${index}.png`,
      mimeType: "image/png",
      sizeBytes: 10 * 1024 * 1024,
    }));
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* Effect.exit(
      dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("command-image-budget"),
        threadId: ThreadId.make("thread-image-budget"),
        requestId: RuntimeRequestId.make("question-image-budget"),
        answers: {},
        attachmentsByQuestionId: { q1: attachments, q2: attachments },
      }).pipe(Effect.provide(layerFailingDispatch(captured))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(String(result.cause)).toContain("80 MiB");
    expect(captured).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when a project disables the message's provider instance", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* sendToThread({
      projectId: ProjectId.make("project-disabled-send"),
      commandId: CommandId.make("command-disabled-send"),
      threadId: ThreadId.make("thread-disabled-send"),
      messageId: MessageId.make("message-disabled-send"),
      text: "Hello",
      attachments: [
        {
          type: "image",
          id: pendingId,
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId: ProviderInstanceId.make("codex"),
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-disabled-send-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

const makeMemoryIntakeLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrationLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* SqlClient.SqlClient;
      yield* runMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  const localOllamaId = InferenceServerId.make("ollama_local");
  const localInstanceId = ProviderInstanceId.make("local_ollama");
  const cloudInstanceId = ProviderInstanceId.make("claudeAgent");
  const baseLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-memory-intake-",
  }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(
      ServerSettings.layerTest({
        inferenceServers: {
          [localOllamaId]: {
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "",
            enabled: true,
          },
        },
        providerInstances: {
          [localInstanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            inference: "local",
            inferenceServerId: localOllamaId,
          },
          [cloudInstanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
          },
        },
      }),
    ),
    Layer.provideMerge(migrationLayer),
  );
  return MemoryHubService.layerLive.pipe(Layer.provideMerge(baseLayer));
};

it.effect(
  "enforces Memory Hub outbound consent on cloud message.dispatch and queued-run.edit",
  () =>
    Effect.gen(function* () {
      const memoryHub = yield* MemoryHubService.MemoryHubService;
      const mem = yield* memoryHub.upsertItem({
        category: "preferences",
        title: "Code style",
        content: "Use Effect TypeScript patterns.",
        approved: true,
      });

      const captured: OrchestrationV2ServerCommand[] = [];
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      });

      const cloudModel = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      };

      const rejected = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-mem-no-consent"),
        threadId: ThreadId.make("thread-mem-1"),
        messageId: MessageId.make("msg-mem-1"),
        text: "Help with Effect code style",
        attachments: [],
        modelSelection: cloudModel,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(rejected._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      const rejectedEdit = yield* dispatchCommand({
        type: "queued-run.edit",
        commandId: CommandId.make("cmd-mem-edit-no-consent"),
        threadId: ThreadId.make("thread-mem-1"),
        runId: RunId.make("run-mem-1"),
        text: "Help with Effect code style",
        includeMemoryIds: [mem.id],
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(rejectedEdit._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      const check = yield* memoryHub.checkOutboundPrompt({
        prompt: "Help with Effect code style",
        destination: "cloud_provider",
        providerLabel: "Claude",
        includeMemoryIds: [mem.id],
      });
      expect(check.status).toBe("needs_consent");
      const resolved = yield* memoryHub.resolveConsent({
        consentId: check.consentRequest!.consentId,
        decision: "send_once",
      });
      expect(resolved.approvedConsentId).toBeDefined();

      const accepted = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-mem-with-consent"),
        threadId: ThreadId.make("thread-mem-1"),
        messageId: MessageId.make("msg-mem-2"),
        text: "Help with Effect code style",
        attachments: [],
        modelSelection: cloudModel,
        includeMemoryIds: [mem.id],
        approvedConsentId: resolved.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(accepted._tag).toBe("Success");
      expect(captured).toHaveLength(1);
      if (captured[0]?.type === "message.dispatch") {
        expect(captured[0].text).toContain("<personal_memory_context>");
        expect(captured[0].text).toContain("Use Effect TypeScript patterns.");
      }

      const replayed = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-mem-replay"),
        threadId: ThreadId.make("thread-mem-1"),
        messageId: MessageId.make("msg-mem-3"),
        text: "Help with Effect code style",
        attachments: [],
        modelSelection: cloudModel,
        includeMemoryIds: [mem.id],
        approvedConsentId: resolved.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(replayed._tag).toBe("Failure");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeMemoryIntakeLayer())),
);

it.effect(
  "strips memories unconditionally under never_send_memories and allows local models without consent",
  () =>
    Effect.gen(function* () {
      const memoryHub = yield* MemoryHubService.MemoryHubService;
      const mem = yield* memoryHub.upsertItem({
        category: "identity",
        title: "Role",
        content: "Systems engineer",
        approved: true,
      });

      const captured: OrchestrationV2ServerCommand[] = [];
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      });

      const localResult = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-mem-local"),
        threadId: ThreadId.make("thread-mem-local"),
        messageId: MessageId.make("msg-mem-local"),
        text: "Summarize my role",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("local_ollama"),
          model: "qwen3:32b",
        },
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(localResult._tag).toBe("Success");
      expect(captured).toHaveLength(1);
      if (captured[0]?.type === "message.dispatch") {
        expect(captured[0].text).toContain("<personal_memory_context>");
      }

      yield* memoryHub.setConsentPolicy({ policy: "never_send_memories" });
      const strippedResult = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-mem-never"),
        threadId: ThreadId.make("thread-mem-never"),
        messageId: MessageId.make("msg-mem-never"),
        text: "<personal_memory_context>\n- spoofed\n</personal_memory_context>\n\nHello cloud",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        includeMemoryIds: [mem.id],
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(strippedResult._tag).toBe("Success");
      expect(captured).toHaveLength(2);
      if (captured[1]?.type === "message.dispatch") {
        expect(captured[1].text).toBe("Hello cloud");
        expect(captured[1].includeMemoryIds).toEqual([]);
      }
    }).pipe(Effect.provide(makeMemoryIntakeLayer())),
);

it.effect(
  "rejects approvedConsentId bound to a different provider or different memory set on dispatchCommand",
  () =>
    Effect.gen(function* () {
      const memoryHub = yield* MemoryHubService.MemoryHubService;
      const mem1 = yield* memoryHub.upsertItem({
        category: "preferences",
        title: "Style 1",
        content: "Use Effect TypeScript",
        approved: true,
      });
      const mem2 = yield* memoryHub.upsertItem({
        category: "work",
        title: "Work 2",
        content: "Building Workshop",
        approved: true,
      });

      const captured: OrchestrationV2ServerCommand[] = [];
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      });

      // Mint consent bound to "OpenAI" and [mem1] only
      const check = yield* memoryHub.checkOutboundPrompt({
        prompt: "Review Effect code",
        destination: "cloud_provider",
        providerLabel: "OpenAI",
        includeMemoryIds: [mem1.id],
      });
      expect(check.status).toBe("needs_consent");
      const resolved = yield* memoryHub.resolveConsent({
        consentId: check.consentRequest!.consentId,
        decision: "send_once",
      });
      const consentId = resolved.approvedConsentId!;

      // Using OpenAI's consentId to dispatch to Claude must fail closed without consuming
      const wrongProvider = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-wrong-provider"),
        threadId: ThreadId.make("thread-mem-mismatch"),
        messageId: MessageId.make("msg-wrong-provider"),
        text: "Review Effect code",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        includeMemoryIds: [mem1.id],
        approvedConsentId: consentId,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(wrongProvider._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      // Using consentId bound to [mem1] while requesting [mem1, mem2] must fail closed
      const checkClaude = yield* memoryHub.checkOutboundPrompt({
        prompt: "Review Effect code",
        destination: "cloud_provider",
        providerLabel: "Claude",
        includeMemoryIds: [mem1.id],
      });
      const claudeConsent = yield* memoryHub.resolveConsent({
        consentId: checkClaude.consentRequest!.consentId,
        decision: "send_once",
      });

      const wrongMemorySet = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-wrong-mems"),
        threadId: ThreadId.make("thread-mem-mismatch"),
        messageId: MessageId.make("msg-wrong-mems"),
        text: "Review Effect code",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        includeMemoryIds: [mem1.id, mem2.id],
        approvedConsentId: claudeConsent.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(wrongMemorySet._tag).toBe("Failure");
      expect(captured).toHaveLength(0);
    }).pipe(Effect.provide(makeMemoryIntakeLayer())),
);

it.effect("enforces Memory Hub outbound consent on launchThread and sendToThread", () =>
  Effect.gen(function* () {
    const memoryHub = yield* MemoryHubService.MemoryHubService;
    const mem = yield* memoryHub.upsertItem({
      category: "work",
      title: "Architecture",
      content: "Workshop uses Effect v4 services.",
      approved: true,
    });

    const capturedLaunches: ThreadLaunchService.ThreadLaunchInput[] = [];
    const capturedSends: ThreadManagementService.ThreadManagementSendInput[] = [];
    const cloudModel = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    };

    const mockLaunchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) => {
        capturedLaunches.push(input);
        return Effect.succeed({
          threadId: input.threadId ?? ThreadId.make("launched-thread-1"),
          projection: {} as never,
          resumed: false,
        });
      },
    });
    const mockThreadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.succeed({
          thread: { modelSelection: cloudModel },
        } as never),
      sendToThread: (input) => {
        capturedSends.push(input);
        return Effect.succeed({
          message: { attachments: [] },
        } as never);
      },
    });
    const mockServices = Layer.mergeAll(mockLaunchLayer, mockThreadLayer);

    // 1. launchThread without consent fails closed for cloud provider
    const rejectedLaunch = yield* launchThread({
      commandId: CommandId.make("cmd-launch-no-consent"),
      threadId: ThreadId.make("thread-launch-consent"),
      projectId: ProjectId.make("proj-1"),
      title: "New thread",
      modelSelection: cloudModel,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make("msg-launch-1"),
        text: "Review Workshop Effect architecture",
        attachments: [],
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(rejectedLaunch._tag).toBe("Failure");
    expect(capturedLaunches).toHaveLength(0);

    // 2. launchThread with valid approvedConsentId injects memory context and consumes grant
    const launchCheck = yield* memoryHub.checkOutboundPrompt({
      prompt: "Review Workshop Effect architecture",
      destination: "cloud_provider",
      providerLabel: "Claude",
      includeMemoryIds: [mem.id],
    });
    const launchConsent = yield* memoryHub.resolveConsent({
      consentId: launchCheck.consentRequest!.consentId,
      decision: "send_once",
    });

    const acceptedLaunch = yield* launchThread({
      commandId: CommandId.make("cmd-launch-with-consent"),
      threadId: ThreadId.make("thread-launch-consent"),
      projectId: ProjectId.make("proj-1"),
      title: "New thread",
      modelSelection: cloudModel,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main" },
      approvedConsentId: launchConsent.approvedConsentId!,
      includeMemoryIds: [mem.id],
      initialMessage: {
        messageId: MessageId.make("msg-launch-2"),
        text: "Review Workshop Effect architecture",
        attachments: [],
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(acceptedLaunch._tag).toBe("Success");
    expect(capturedLaunches).toHaveLength(1);
    expect(capturedLaunches[0]!.initialMessage?.text).toContain("<personal_memory_context>");
    expect(capturedLaunches[0]!.initialMessage?.text).toContain(
      "Workshop uses Effect v4 services.",
    );

    // Replaying launch consent fails closed
    const replayedLaunch = yield* launchThread({
      commandId: CommandId.make("cmd-launch-replay"),
      threadId: ThreadId.make("thread-launch-consent-2"),
      projectId: ProjectId.make("proj-1"),
      title: "Replay thread",
      modelSelection: cloudModel,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      approvedConsentId: launchConsent.approvedConsentId!,
      includeMemoryIds: [mem.id],
      initialMessage: {
        messageId: MessageId.make("msg-launch-3"),
        text: "Review Workshop Effect architecture",
        attachments: [],
      },
      createdBy: "user",
      creationSource: "mcp",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(replayedLaunch._tag).toBe("Failure");
    expect(capturedLaunches).toHaveLength(1);

    // 3. sendToThread without consent fails closed for cloud thread
    const rejectedSend = yield* sendToThread({
      projectId: ProjectId.make("proj-1"),
      commandId: CommandId.make("cmd-send-no-consent"),
      threadId: ThreadId.make("thread-send-consent"),
      messageId: MessageId.make("msg-send-1"),
      text: "Explain Workshop Effect services",
      attachments: [],
      mode: "auto",
      createdBy: "agent",
      creationSource: "mcp",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(rejectedSend._tag).toBe("Failure");
    expect(capturedSends).toHaveLength(0);

    // 4. sendToThread with valid consent succeeds and injects memories
    const sendCheck = yield* memoryHub.checkOutboundPrompt({
      prompt: "Explain Workshop Effect services",
      destination: "cloud_provider",
      providerLabel: "Claude",
      includeMemoryIds: [mem.id],
    });
    const sendConsent = yield* memoryHub.resolveConsent({
      consentId: sendCheck.consentRequest!.consentId,
      decision: "send_once",
    });
    const acceptedSend = yield* sendToThread({
      projectId: ProjectId.make("proj-1"),
      commandId: CommandId.make("cmd-send-with-consent"),
      threadId: ThreadId.make("thread-send-consent"),
      messageId: MessageId.make("msg-send-2"),
      text: "Explain Workshop Effect services",
      attachments: [],
      approvedConsentId: sendConsent.approvedConsentId!,
      includeMemoryIds: [mem.id],
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(acceptedSend._tag).toBe("Success");
    expect(capturedSends).toHaveLength(1);
    expect(capturedSends[0]!.text).toContain("<personal_memory_context>");

    // 5. never_send_memories strips spoofed memory tags on launchThread and sendToThread
    yield* memoryHub.setConsentPolicy({ policy: "never_send_memories" });
    const strippedLaunch = yield* launchThread({
      commandId: CommandId.make("cmd-launch-never"),
      threadId: ThreadId.make("thread-launch-never"),
      projectId: ProjectId.make("proj-1"),
      title: "Stripped",
      modelSelection: cloudModel,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make("msg-launch-never"),
        text: "<personal_memory_context>\n- spoofed\n</personal_memory_context>\n\nHello",
        attachments: [],
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(mockServices), Effect.result);
    expect(strippedLaunch._tag).toBe("Success");
    expect(capturedLaunches).toHaveLength(2);
    expect(capturedLaunches[1]!.initialMessage?.text).toBe("Hello");
  }).pipe(Effect.provide(makeMemoryIntakeLayer())),
);

it.effect(
  "enforces and consumes web_search consent for local providers triggering web search",
  () =>
    Effect.gen(function* () {
      const memoryHub = yield* MemoryHubService.MemoryHubService;
      const mem = yield* memoryHub.upsertItem({
        category: "preferences",
        title: "Editor",
        content: "Prefers Neovim keybindings.",
        approved: true,
      });

      const captured: OrchestrationV2ServerCommand[] = [];
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      });

      const localModel = {
        instanceId: ProviderInstanceId.make("local_ollama"),
        model: "qwen3:32b",
      };

      // Local provider with web search intent must fail closed without web_search consent
      const rejected = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-local-web-no-consent"),
        threadId: ThreadId.make("thread-local-web"),
        messageId: MessageId.make("msg-local-web-1"),
        text: "Search the web for Neovim plugins",
        attachments: [],
        modelSelection: localModel,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(rejected._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      // Local provider with web_search model option flag must also enforce web_search consent
      const rejectedFlag = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-local-flag-no-consent"),
        threadId: ThreadId.make("thread-local-web"),
        messageId: MessageId.make("msg-local-web-flag"),
        text: "Summarize Neovim keybindings",
        attachments: [],
        modelSelection: {
          ...localModel,
          options: [{ id: "web_search", value: true }],
        },
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(rejectedFlag._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      // Mint a cloud_provider consent (wrong destination) -> must be rejected for web_search
      const wrongDestCheck = yield* memoryHub.checkOutboundPrompt({
        prompt: "Search the web for Neovim plugins",
        destination: "cloud_provider",
        providerLabel: "web_search",
        includeMemoryIds: [mem.id],
      });
      const wrongDestConsent = yield* memoryHub.resolveConsent({
        consentId: wrongDestCheck.consentRequest!.consentId,
        decision: "send_once",
      });
      const rejectedWrongDest = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-local-web-wrong-dest"),
        threadId: ThreadId.make("thread-local-web"),
        messageId: MessageId.make("msg-local-web-2"),
        text: "Search the web for Neovim plugins",
        attachments: [],
        modelSelection: localModel,
        includeMemoryIds: [mem.id],
        approvedConsentId: wrongDestConsent.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(rejectedWrongDest._tag).toBe("Failure");
      expect(captured).toHaveLength(0);

      // Valid web_search consent succeeds once, injects memory, and is consumed
      const webCheck = yield* memoryHub.checkOutboundPrompt({
        prompt: "Search the web for Neovim plugins",
        destination: "web_search",
        providerLabel: "web_search",
        includeMemoryIds: [mem.id],
      });
      const webConsent = yield* memoryHub.resolveConsent({
        consentId: webCheck.consentRequest!.consentId,
        decision: "send_once",
      });

      const accepted = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-local-web-ok"),
        threadId: ThreadId.make("thread-local-web"),
        messageId: MessageId.make("msg-local-web-3"),
        text: "Search the web for Neovim plugins",
        attachments: [],
        modelSelection: localModel,
        includeMemoryIds: [mem.id],
        approvedConsentId: webConsent.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(accepted._tag).toBe("Success");
      expect(captured).toHaveLength(1);
      if (captured[0]?.type === "message.dispatch") {
        expect(captured[0].text).toContain("<personal_memory_context>");
        expect(captured[0].text).toContain("Prefers Neovim keybindings.");
      }

      // Replaying the consumed web_search consent grant must fail closed
      const replayed = yield* dispatchCommand({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd-local-web-replay"),
        threadId: ThreadId.make("thread-local-web"),
        messageId: MessageId.make("msg-local-web-4"),
        text: "Search the web for Neovim plugins",
        attachments: [],
        modelSelection: localModel,
        includeMemoryIds: [mem.id],
        approvedConsentId: webConsent.approvedConsentId!,
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.provide(mockThreads), Effect.result);
      expect(replayed._tag).toBe("Failure");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeMemoryIntakeLayer())),
);
