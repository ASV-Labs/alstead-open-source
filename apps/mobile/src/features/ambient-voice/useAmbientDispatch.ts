import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ThreadId,
  type AgentId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { useCallback } from "react";

import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { uuidv4 } from "../../lib/uuid";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import type { WatchPromptAckCode } from "./ambientBridge";
import { resolveAmbientDispatchTarget } from "./ambientState";

export interface AmbientDispatchInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | null;
  readonly agentId?: AgentId | null;
  readonly text: string;
}

export interface AmbientDispatchResult {
  readonly ok: boolean;
  readonly code?: WatchPromptAckCode;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string;
  readonly userMessageId?: MessageId | null;
  readonly error?: string;
}

/**
 * Shared prompt dispatcher for the Android home screen widget and the
 * Wear OS watch companion. Sends into the project's explicit or latest active
 * thread (or starts a new thread if none exists), with optional Board-agent
 * targeting. Fails closed when the targeted computer or thread is offline.
 */
export function useAmbientDispatch() {
  const projects = useProjects();
  const threads = useThreadShells();
  const serverConfigs = useServerConfigs();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const startTurn = useAtomCommand(threadEnvironment.startTurn, "send voice prompt");
  const mutateBoard = useAtomCommand(serverEnvironment.mutateAgentBoard, "file voice board card");

  return useCallback(
    async (input: AmbientDispatchInput): Promise<AmbientDispatchResult> => {
      const text = input.text.trim();
      if (!text) {
        return {
          ok: false,
          environmentId: input.environmentId,
          threadId: null,
          threadTitle: "",
          error: "Nothing was spoken.",
        };
      }

      const targetResolution = resolveAmbientDispatchTarget({
        environmentId: input.environmentId,
        projectId: input.projectId,
        threadId: input.agentId ? null : input.threadId,
        projects,
        threads,
        environments: connectedEnvironments,
      });
      if (!targetResolution.ok) {
        return {
          ok: false,
          code: targetResolution.code,
          environmentId: input.environmentId,
          threadId: null,
          threadTitle: targetResolution.threadTitle,
          error: targetResolution.error,
        };
      }
      const { project, targetThread } = targetResolution;

      // Optional Board-agent targeting: file a card straight to that agent.
      if (input.agentId) {
        const title = deriveThreadTitleSeed({ text, attachments: [] });
        const result = await mutateBoard({
          environmentId: input.environmentId,
          input: {
            type: "createCard",
            input: {
              projectId: input.projectId,
              title,
              doneWhen: text,
              notes: "Filed via Alstead voice",
              agentId: input.agentId,
            },
          },
        });
        if (result._tag === "Success") {
          return {
            ok: true,
            environmentId: input.environmentId,
            threadId: null,
            threadTitle: title,
          };
        }
        return {
          ok: false,
          code: "DISPATCH_FAILED",
          environmentId: input.environmentId,
          threadId: null,
          threadTitle: title,
          error: "Could not file card for that agent.",
        };
      }

      const createdAt = new Date().toISOString();
      const commandId = CommandId.make(uuidv4());
      const messageId = MessageId.make(uuidv4());

      if (targetThread) {
        const result = await startTurn({
          environmentId: input.environmentId,
          input: {
            commandId,
            creationSource: "mobile",
            threadId: targetThread.id,
            message: {
              messageId,
              role: "user",
              text,
              attachments: [],
            },
            modelSelection: targetThread.modelSelection,
            titleSeed: deriveThreadTitleSeed({ text, attachments: [] }),
            runtimeMode: targetThread.runtimeMode,
            interactionMode: targetThread.interactionMode,
            createdAt,
          },
        });

        if (result._tag === "Success") {
          return {
            ok: true,
            environmentId: input.environmentId,
            threadId: targetThread.id,
            threadTitle: targetThread.title,
            userMessageId: messageId,
          };
        }
        return {
          ok: false,
          environmentId: input.environmentId,
          threadId: targetThread.id,
          threadTitle: targetThread.title,
          error: "Could not deliver message to the computer.",
        };
      }

      // No thread exists in this project yet: create a new local thread and start its first turn.
      const serverConfig = serverConfigs.get(input.environmentId) ?? null;
      const modelOptions = buildModelOptions(
        serverConfig,
        project.defaultModelSelection ?? null,
        undefined,
        input.projectId,
      );
      const modelSelection = resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: project.defaultModelSelection ?? null,
        stickySelection: null,
        modelOptions,
      });

      if (!modelSelection) {
        return {
          ok: false,
          environmentId: input.environmentId,
          threadId: null,
          threadTitle: project.title,
          error: "No enabled model is configured on this computer yet.",
        };
      }

      const newThreadId = ThreadId.make(uuidv4());
      const payload = buildProjectThreadStartTurnInput({
        projectId: input.projectId,
        projectCwd: project.workspaceRoot,
        threadId: newThreadId,
        commandId,
        messageId,
        createdAt,
        text,
        uploadedAttachments: [],
        modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        startFromOrigin: false,
        worktreeBranchName: "",
      });

      const result = await startTurn({
        environmentId: input.environmentId,
        input: payload,
      });

      if (result._tag === "Success") {
        return {
          ok: true,
          environmentId: input.environmentId,
          threadId: newThreadId,
          threadTitle: payload.titleSeed,
          userMessageId: messageId,
        };
      }
      return {
        ok: false,
        environmentId: input.environmentId,
        threadId: null,
        threadTitle: payload.titleSeed,
        error: "Could not start a new thread on this computer.",
      };
    },
    [connectedEnvironments, mutateBoard, projects, serverConfigs, startTurn, threads],
  );
}
