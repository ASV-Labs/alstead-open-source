import type { InferenceServerId, InferenceServerSnapshot, ThreadId } from "@t3tools/contracts";

/** A thread's request held in the gateway's queue for a busy model server. */
export interface ThreadInferenceWait {
  readonly serverId: InferenceServerId;
  readonly serverName: string;
  /** Waiting requests the gateway will start before this one. */
  readonly ahead: number;
}

/**
 * The thread's queued request closest to running, or null when none is waiting. Queue positions
 * start at 1, so the first waiter has nothing ahead of it.
 */
export function threadInferenceWait(
  servers: ReadonlyArray<InferenceServerSnapshot> | null | undefined,
  threadId: ThreadId,
): ThreadInferenceWait | null {
  let best: ThreadInferenceWait | null = null;
  for (const server of servers ?? []) {
    for (const entry of server.gatewayQueue?.waiting ?? []) {
      if (entry.threadId !== threadId) continue;
      const ahead = Math.max(0, entry.position - 1);
      if (best === null || ahead < best.ahead) {
        best = { serverId: server.id, serverName: server.displayName, ahead };
      }
    }
  }
  return best;
}

export function sameThreadInferenceWait(
  a: ThreadInferenceWait | null,
  b: ThreadInferenceWait | null,
): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.serverId === b.serverId &&
      a.serverName === b.serverName &&
      a.ahead === b.ahead)
  );
}

/** "Waiting for rtx · 2 ahead"; "next" once nothing is ahead. */
export function formatThreadInferenceWait(wait: ThreadInferenceWait): string {
  return `Waiting for ${wait.serverName} · ${wait.ahead === 0 ? "next" : `${wait.ahead} ahead`}`;
}
