import { remapComposerContextAttachments } from "@alstead/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  TrimmedNonEmptyString,
  type ChatAttachment,
  type CommandId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  type ThreadId,
} from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as MemoryHubService from "../memory/MemoryHubService.ts";
import * as OutboundConsentGate from "../memory/OutboundConsentGate.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// These dispatcher failures occur in receipt validation or planning, before
// commitCommand. Generic dispatch errors can follow a commit and remain uncertain.
// A disabled-instance refusal comes from ThreadManagementService.dispatch's
// own enablement check, which also runs before any commit is attempted.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadAboveModeLimitError":
    case "ThreadManagementProviderInstanceDisabledError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);
const decodeTrimmedNonEmpty = Schema.decodeUnknownSync(TrimmedNonEmptyString);

const PERSONAL_MEMORY_BLOCK_PATTERN =
  /<personal_memory_context>[\s\S]*?<\/personal_memory_context>\s*/gi;

const WEB_SEARCH_PROMPT_HINT_PATTERN =
  /\b(?:web[\s_-]?search|search\s+the\s+web|look\s+up\s+online)\b/i;

function detectWebSearchIntent(input: {
  readonly text: string;
  readonly modelSelection?: Pick<ModelSelection, "options"> | null | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
}): boolean {
  const userText = input.text.replace(PERSONAL_MEMORY_BLOCK_PATTERN, "");
  if (WEB_SEARCH_PROMPT_HINT_PATTERN.test(userText)) {
    return true;
  }
  if (
    input.modelSelection?.options?.some(
      (opt) =>
        /^(?:web[_-]?search|search)$/i.test(opt.id) &&
        (opt.value === true ||
          (typeof opt.value === "string" &&
            !/^(?:false|off|disabled|none|0)$/i.test(opt.value.trim()))),
    )
  ) {
    return true;
  }
  if (
    input.context?.records.some(
      (rec) =>
        rec.kind === "web_search" ||
        rec.kind === "web-search" ||
        (rec.kind === "skill" &&
          "name" in rec &&
          typeof rec.name === "string" &&
          /web[_-]?search/i.test(rec.name)),
    )
  ) {
    return true;
  }
  return false;
}

export interface EnforceMemoryHubTextInput {
  readonly commandId: CommandId;
  readonly commandType: string;
  readonly threadId?: ThreadId | undefined;
  readonly text: string;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly approvedConsentId?: string | undefined;
  readonly includeMemoryIds?: ReadonlyArray<string> | undefined;
}

export interface EnforceMemoryHubTextResult {
  readonly text: string;
  readonly includeMemoryIds?: ReadonlyArray<typeof TrimmedNonEmptyString.Type> | undefined;
}

export const enforceMemoryHubForText = Effect.fn("ThreadMessageIntake.enforceMemoryHubForText")(
  function* (
    input: EnforceMemoryHubTextInput,
    threads?: ThreadManagement.ThreadManagementService["Service"],
  ): Effect.fn.Return<EnforceMemoryHubTextResult, Orchestrator.OrchestratorCommandRejectedError> {
    // Explicit zero-memory opt-out (e.g. HALO hands-free voice turns or "Send without memories"):
    // strip any pre-formatted memory block and bypass Memory Hub selection & outbound consent gate.
    if (input.includeMemoryIds !== undefined && input.includeMemoryIds.length === 0) {
      const cleanedText = input.text.replace(PERSONAL_MEMORY_BLOCK_PATTERN, "").trimStart();
      return {
        text: cleanedText,
        includeMemoryIds: [],
      };
    }

    const memoryHubOption = yield* Effect.serviceOption(MemoryHubService.MemoryHubService);
    const consentGateOption = yield* Effect.serviceOption(OutboundConsentGate.OutboundConsentGate);
    if (Option.isNone(memoryHubOption) || Option.isNone(consentGateOption)) {
      return {
        text: input.text,
        ...(input.includeMemoryIds !== undefined
          ? { includeMemoryIds: input.includeMemoryIds.map((id) => decodeTrimmedNonEmpty(id)) }
          : {}),
      };
    }

    const memoryHub = memoryHubOption.value;
    const consentGate = consentGateOption.value;

    const selection = yield* memoryHub
      .selectContextForTurn({
        prompt: input.text,
        ...(input.includeMemoryIds !== undefined
          ? { includeMemoryIds: input.includeMemoryIds }
          : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorCommandRejectedError({
              commandId: input.commandId,
              commandType: input.commandType,
              cause,
            }),
        ),
      );

    const settingsServiceOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const settings = Option.isSome(settingsServiceOption)
      ? yield* settingsServiceOption.value.getSettings.pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
      : undefined;

    const explicitModelSelection = input.modelSelection ?? undefined;
    const threadRecord =
      explicitModelSelection === undefined && input.threadId !== undefined && threads !== undefined
        ? yield* Effect.suspend(() => threads.getThreadRecords(input.threadId!, [])).pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          )
        : null;
    const modelSelection =
      explicitModelSelection ??
      threadRecord?.thread.modelSelection ??
      settings?.defaultModelSelection;

    const forceWebSearch = detectWebSearchIntent({
      text: input.text,
      modelSelection,
      context: input.context,
    });

    const target = OutboundConsentGate.classifyProviderOutboundTarget({
      ...(modelSelection !== undefined && modelSelection !== null ? { modelSelection } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(forceWebSearch ? { forceWebSearch: true } : {}),
    });

    if (target.isOutbound) {
      const alternateProviderLabels =
        forceWebSearch && target.providerLabel === "web_search"
          ? [
              OutboundConsentGate.classifyProviderOutboundTarget({
                ...(modelSelection !== undefined && modelSelection !== null
                  ? { modelSelection }
                  : {}),
                ...(settings !== undefined ? { settings } : {}),
              }).providerLabel,
            ]
          : undefined;
      const enforced = yield* consentGate
        .enforceTurnOutbound({
          destination: target.destination,
          providerLabel: target.providerLabel,
          ...(alternateProviderLabels !== undefined ? { alternateProviderLabels } : {}),
          selectedItems: selection.items,
          ...(input.approvedConsentId !== undefined
            ? { approvedConsentId: input.approvedConsentId }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new Orchestrator.OrchestratorCommandRejectedError({
                commandId: input.commandId,
                commandType: input.commandType,
                cause,
              }),
          ),
        );

      if (
        enforced.status === "stripped" ||
        (input.includeMemoryIds !== undefined && input.includeMemoryIds.length === 0)
      ) {
        const cleanedText = input.text.replace(PERSONAL_MEMORY_BLOCK_PATTERN, "").trimStart();
        return {
          text: cleanedText,
          includeMemoryIds: [],
        };
      }

      if (enforced.allowedMemoryIds.length > 0 && selection.formattedContext !== null) {
        const nextText = input.text.includes("<personal_memory_context>")
          ? input.text
          : `${selection.formattedContext}\n\n${input.text}`;
        return {
          text: nextText,
          includeMemoryIds: enforced.allowedMemoryIds.map((id) => decodeTrimmedNonEmpty(id)),
        };
      }

      return {
        text: input.text,
        ...(input.includeMemoryIds !== undefined
          ? { includeMemoryIds: input.includeMemoryIds.map((id) => decodeTrimmedNonEmpty(id)) }
          : {}),
      };
    }

    if (selection.formattedContext !== null && selection.items.length > 0) {
      const nextText = input.text.includes("<personal_memory_context>")
        ? input.text
        : `${selection.formattedContext}\n\n${input.text}`;
      return {
        text: nextText,
        includeMemoryIds: selection.items.map((item) => item.id),
      };
    }

    return {
      text: input.text,
      ...(input.includeMemoryIds !== undefined
        ? { includeMemoryIds: input.includeMemoryIds.map((id) => decodeTrimmedNonEmpty(id)) }
        : {}),
    };
  },
);

type MemoryGatedCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "queued-run.edit" }
>;

const enforceMemoryHubForCommand = Effect.fn("ThreadMessageIntake.enforceMemoryHubForCommand")(
  function* (
    command: MemoryGatedCommand,
    threads: ThreadManagement.ThreadManagementService["Service"],
  ): Effect.fn.Return<MemoryGatedCommand, Orchestrator.OrchestratorCommandRejectedError> {
    const enforced = yield* enforceMemoryHubForText(
      {
        commandId: command.commandId,
        commandType: command.type,
        threadId: command.threadId,
        text: command.text,
        ...(command.type === "message.dispatch" && command.modelSelection !== undefined
          ? { modelSelection: command.modelSelection }
          : {}),
        ...(command.context !== undefined ? { context: command.context } : {}),
        ...(command.approvedConsentId !== undefined
          ? { approvedConsentId: command.approvedConsentId }
          : {}),
        ...(command.includeMemoryIds !== undefined
          ? { includeMemoryIds: command.includeMemoryIds }
          : {}),
      },
      threads,
    );
    return {
      ...command,
      text: enforced.text,
      ...(enforced.includeMemoryIds !== undefined
        ? { includeMemoryIds: enforced.includeMemoryIds }
        : {}),
    };
  },
);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.map((attachment) =>
      resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      }),
    ),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  command: OrchestrationV2Command,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    // Claims accumulate across questions, so all of preparation shares one
    // rollback boundary: any failure before dispatch removes every new copy.
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@alstead/contracts").UserInputAttachments = {};
      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });
        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }
      const answers = yield* appendUserInputAttachmentPaths({
        answers: command.answers ?? {},
        attachmentsByQuestionId,
        attachmentsDir: config.attachmentsDir,
      }).pipe(
        Effect.mapError(
          (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
        ),
      );
      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.tap((result) => {
          // A replayed receipt reports the first attempt's answer, so this
          // attempt's copies go unreferenced and are released. The resolved
          // turn item proves the respond was applied; questionAnswer is only
          // recorded when the accepted command carried attachments, so its
          // absence means the accepted answer referenced no copies. With no
          // resolved item at all the outcome is ambiguous and everything stays.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (command.type !== "message.dispatch" && command.type !== "queued-run.edit") {
    return yield* threads.dispatch(command);
  }
  const enforcedCommand = yield* enforceMemoryHubForCommand(command, threads);
  if (enforcedCommand.type === "queued-run.edit" && enforcedCommand.attachments === undefined) {
    return yield* threads.dispatch(enforcedCommand);
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: enforcedCommand.threadId,
    attachments: enforcedCommand.attachments ?? [],
  });
  return yield* threads
    .dispatch({
      ...enforcedCommand,
      attachments: claimed.attachments,
      ...(enforcedCommand.context
        ? {
            context: remapComposerContextAttachments(
              enforcedCommand.context,
              enforcedCommand.attachments ?? [],
              claimed.attachments,
            ),
          }
        : {}),
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const enforced = yield* enforceMemoryHubForText(
    {
      commandId: input.commandId,
      commandType: "message.dispatch",
      threadId: input.threadId,
      text: input.text,
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      ...(input.approvedConsentId !== undefined
        ? { approvedConsentId: input.approvedConsentId }
        : {}),
      ...(input.includeMemoryIds !== undefined ? { includeMemoryIds: input.includeMemoryIds } : {}),
    },
    threads,
  );
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads
    .sendToThread({
      ...input,
      text: enforced.text,
      ...(enforced.includeMemoryIds !== undefined
        ? { includeMemoryIds: enforced.includeMemoryIds }
        : {}),
      attachments: claimed.attachments,
    })
    .pipe(
      Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const enforcedInput: ThreadLaunch.ThreadLaunchInput =
    input.initialMessage === undefined
      ? input
      : yield* enforceMemoryHubForText({
          commandId: input.commandId,
          commandType: "message.dispatch",
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          text: input.initialMessage.text,
          modelSelection: input.modelSelection,
          ...(input.initialMessage.context !== undefined
            ? { context: input.initialMessage.context }
            : {}),
          ...(input.approvedConsentId !== undefined
            ? { approvedConsentId: input.approvedConsentId }
            : {}),
          ...(input.includeMemoryIds !== undefined
            ? { includeMemoryIds: input.includeMemoryIds }
            : {}),
        }).pipe(
          Effect.mapError(
            (err) =>
              new ThreadLaunch.ThreadLaunchError({
                operation: "dispatch-message",
                commandId: input.commandId,
                projectId: input.projectId,
                ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                cause: err.cause,
              }),
          ),
          Effect.map((enforced) => ({
            ...input,
            ...(enforced.includeMemoryIds !== undefined
              ? { includeMemoryIds: enforced.includeMemoryIds }
              : {}),
            initialMessage: {
              ...input.initialMessage!,
              text: enforced.text,
            },
          })),
        );
  yield* AttachmentClaims.validateAttachmentLimits(enforcedInput.initialMessage?.attachments ?? []);
  if (!enforcedInput.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    return yield* launches.launch(enforcedInput);
  }
  if (enforcedInput.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: enforcedInput.threadId,
    attachments: enforcedInput.initialMessage.attachments,
  });
  return yield* launches
    .launch({
      ...enforcedInput,
      initialMessage: {
        ...enforcedInput.initialMessage,
        attachments: claimed.attachments,
        ...(enforcedInput.initialMessage.context
          ? {
              context: remapComposerContextAttachments(
                enforcedInput.initialMessage.context,
                enforcedInput.initialMessage.attachments,
                claimed.attachments,
              ),
            }
          : {}),
      },
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }
        // Project/receipt reads precede message dispatch. The create-thread error
        // also wraps post-message projection reads, so its tag alone is not proof.
        // The initial message's own dispatch can still find the instance newly
        // disabled, which wraps the same tag handled above instead of surfacing
        // it directly, so the guard below also recognizes it.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              error.cause._tag !== "OrchestratorProjectionError") &&
            dispatchWasNotAccepted(error.cause));
        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
