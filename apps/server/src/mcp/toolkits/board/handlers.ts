import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as AgentBoardService from "../../../agentBoard/AgentBoardService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BoardToolkit } from "./tools.ts";

const boardFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

/** The calling thread, or the failure every board tool gives a caller that isn't one. */
const callerThread = (tool: string) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_credential_required",
        message: `${tool} works only from a Workshop thread.`,
      });
    }
    return scope.thread.threadId;
  });

export const layer = McpToolAccess.toLayer(BoardToolkit, {
  board_read: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("board_read");
      const board = yield* AgentBoardService.AgentBoardService;
      return yield* board.readBoardFromThread({ threadId }).pipe(Effect.mapError(boardFailure));
    }),
  ),
  board_assign_card: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("board_assign_card");
      const board = yield* AgentBoardService.AgentBoardService;
      return yield* board
        .assignCardFromThread({ threadId, ...input })
        .pipe(Effect.mapError(boardFailure));
    }),
  ),
  board_file_card: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.thread === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_credential_required",
          message: "board_file_card works only from a thread running a board card.",
        });
      }
      const board = yield* AgentBoardService.AgentBoardService;
      return yield* board
        .fileCardFromThread({ threadId: scope.thread.threadId, ...input })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
});
