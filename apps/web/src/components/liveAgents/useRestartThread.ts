import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useCallback } from "react";

import { newMessageId } from "~/lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

export const RESTART_MESSAGE =
  "Your last run stopped before it finished. Continue where you left off.";

/** True when a thread's run failed and Restart can pick it up. A usage limit
    has its own recovery, so it isn't offered there. */
export function canRestartThread(thread: Pick<EnvironmentThreadShell, "runtime">): boolean {
  return thread.runtime?.status === "failed" && thread.runtime.lastErrorClass !== "usage_limit";
}

/**
 * Restart, like Orca's restart chip: a new turn in the same thread, so the
 * agent keeps its folder, account, model and history. It's queued like a typed
 * follow-up and never interrupts a run.
 */
export function useRestartThread() {
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return useCallback(
    async (
      thread: Pick<
        EnvironmentThreadShell,
        "environmentId" | "id" | "runtimeMode" | "interactionMode"
      >,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
      const result = await startTurn({
        environmentId: EnvironmentId.make(thread.environmentId),
        input: {
          threadId: ThreadId.make(thread.id),
          message: {
            messageId: newMessageId(),
            role: "user",
            text: RESTART_MESSAGE,
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          dispatchMode: "queue",
        },
      });
      if (result._tag === "Success") return { ok: true };
      const error = squashAtomCommandFailure(result);
      return {
        ok: false,
        error:
          error instanceof Error && error.message ? error.message : "Couldn't restart. Try again.",
      };
    },
    [startTurn],
  );
}
