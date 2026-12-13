import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CoworkService from "../../../cowork/CoworkService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CoworkToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(CoworkToolkit, {
  ask_coworker_agent: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const hopCount = input.hopCount ?? 0;
      if (hopCount >= CoworkService.MAX_COWORK_HOP_DEPTH) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Agent-to-agent query hop limit exceeded (hopCount=${hopCount}, maxDepth=${CoworkService.MAX_COWORK_HOP_DEPTH}).`,
        });
      }

      const cowork = yield* CoworkService.CoworkService;
      return yield* cowork
        .query({
          projectCwd: input.projectCwd,
          callerHandle: input.callerHandle,
          prompt: input.prompt,
          hopCount,
          ...(input.callerAgentId !== undefined ? { callerAgentId: input.callerAgentId } : {}),
          ...(input.visitedAgents !== undefined ? { visitedAgents: input.visitedAgents } : {}),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: error.code === "access_denied" ? "capability_denied" : "invalid_request",
                message: error.message,
              }),
          ),
        );
    }),
  ),
});
