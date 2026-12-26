import { OrchestratorMcpFailure } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoworkService from "../../../cowork/CoworkService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CoworkToolkit } from "./tools.ts";

function resolveMcpTrustedCaller(
  scope: McpInvocationContext.McpInvocationScope,
): CoworkService.CoworkQueryTrustedContext | null {
  if (scope.client !== undefined) {
    const sessionId = scope.client.sessionId.trim();
    if (sessionId.length === 0) return null;
    const label = scope.client.label.trim();
    return {
      authenticatedCallerId: `mcp-client:${sessionId}`,
      ...(label.length > 0 ? { authenticatedCallerLabel: label } : {}),
    };
  }
  if (scope.thread !== undefined) {
    const threadId = scope.thread.threadId.trim();
    if (threadId.length === 0) return null;
    return {
      authenticatedCallerId: `mcp-thread:${threadId}`,
      authenticatedCallerLabel: `thread:${threadId}`,
    };
  }
  return null;
}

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

      const scope = yield* McpInvocationContext.McpInvocationContext;
      const trustedCaller = resolveMcpTrustedCaller(scope);
      if (trustedCaller === null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Authenticated MCP caller context is required for ask_coworker_agent.",
        });
      }

      const cowork = yield* CoworkService.CoworkService;
      const serverSettingsOption = yield* Effect.serviceOption(
        ServerSettings.ServerSettingsService,
      );
      const serverWatchlist = Option.isSome(serverSettingsOption)
        ? yield* serverSettingsOption.value.getSettings.pipe(
            Effect.map((settings) => settings.securityScanWatchlist),
            Effect.orElseSucceed(() => []),
          )
        : [];
      const hopToken =
        CoworkService.extractHopTokenFromCallerAgentId(input.callerAgentId) ??
        cowork.resolveActiveHopToken?.(
          trustedCaller.authenticatedCallerId,
          trustedCaller.authenticatedCallerLabel,
        );
      return yield* cowork
        .query(
          {
            projectCwd: input.projectCwd,
            callerHandle:
              trustedCaller.authenticatedCallerLabel ?? trustedCaller.authenticatedCallerId,
            prompt: input.prompt,
            hopCount,
            ...(input.callerAgentId !== undefined ? { callerAgentId: input.callerAgentId } : {}),
            ...(input.visitedAgents !== undefined ? { visitedAgents: input.visitedAgents } : {}),
            ...(serverWatchlist.length > 0 ? { customWatchlist: serverWatchlist } : {}),
          },
          {
            ...trustedCaller,
            ...(hopToken !== undefined ? { hopToken } : {}),
          },
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error.code === "access_denied" || error.code === "caller_not_allowed"
                    ? "capability_denied"
                    : "invalid_request",
                message: error.message,
              }),
          ),
        );
    }),
  ),
});
