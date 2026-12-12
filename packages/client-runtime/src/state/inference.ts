import type {
  ComputerHardware,
  EnvironmentId,
  InferenceServerSnapshot,
  InferenceStopReason,
  InferenceThreadStop,
  InferenceUsageWindow,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { sameThreadInferenceWait, threadInferenceWait } from "./inferenceActivity.ts";
import type { ThreadRunSummary } from "./models.ts";
import { type AtomCommandResult, runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

type ServerEnvironmentAtoms<R, E> = Pick<
  ReturnType<typeof createServerEnvironmentAtoms<R, E>>,
  | "configValueAtom"
  | "inferenceServersValueAtom"
  | "getInferenceUsage"
  | "getThreadInferenceRequest"
  | "getComputerHardware"
>;

type StopServerEnvironmentAtoms<R, E> = Pick<
  ReturnType<typeof createServerEnvironmentAtoms<R, E>>,
  "getThreadInferenceStop"
>;

export interface ThreadKey {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function settled<A, E>(result: AtomCommandResult<A, E>): Effect.Effect<A, E> {
  return result._tag === "Success" ? Effect.succeed(result.value) : Effect.failCause(result.cause);
}

/** Inference reads each client binds to its own server environment atoms. */
export function createInferenceAtoms<R, E>(server: ServerEnvironmentAtoms<R, E>) {
  /** Only this thread's place in a gateway queue, so queue pushes for other threads render nothing. */
  const threadInferenceWaitAtom = Atom.family(({ environmentId, threadId }: ThreadKey) =>
    Atom.make((get) =>
      threadInferenceWait(get(server.inferenceServersValueAtom(environmentId)), threadId),
    ).pipe(
      Atom.withEquality(sameThreadInferenceWait),
      Atom.withLabel(`inference-thread-wait:${environmentId}:${threadId}`),
    ),
  );

  /**
   * Whether the computer runs the inference gateway and has a model server registered, which
   * the gateway reads depend on. Older servers lack the capability and reject those reads.
   */
  const hasInferenceGatewayAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(server.configValueAtom(environmentId))?.environment.capabilities.inferenceGateway ===
          true && (get(server.inferenceServersValueAtom(environmentId))?.length ?? 0) > 0,
    ).pipe(Atom.withLabel(`inference-has-gateway:${environmentId}`)),
  );

  /** Of the computers (ids as a JSON array), those with the inference gateway, in order. */
  const environmentsWithInferenceGatewayAtom = Atom.family((idsJson: string) =>
    Atom.make((get) =>
      (JSON.parse(idsJson) as EnvironmentId[]).filter((id) => get(hasInferenceGatewayAtom(id))),
    ).pipe(
      Atom.withEquality(
        (a: EnvironmentId[], b: EnvironmentId[]) =>
          a.length === b.length && a.every((id, index) => id === b[index]),
      ),
      Atom.withLabel(`inference-environments:${idsJson}`),
    ),
  );

  /** Gateway usage for one window, read while mounted; switching windows keeps the other briefly. */
  const inferenceUsageAtom = Atom.family(
    ({
      environmentId,
      window,
    }: {
      readonly environmentId: EnvironmentId;
      readonly window: InferenceUsageWindow;
    }) =>
      Atom.make((get) =>
        Effect.promise(() =>
          runAtomCommand(
            get.registry,
            server.getInferenceUsage,
            { environmentId, input: { window } },
            { reportFailure: false },
          ),
        ).pipe(Effect.flatMap(settled)),
      ).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`inference-usage:${environmentId}:${window}`)),
  );

  /**
   * The thread's latest gateway request, read when first mounted. Refresh it when a newer request
   * may exist, such as when a turn finishes; a refresh keeps the shown request until the new one
   * lands, so nothing blinks out.
   */
  const threadInferenceRequestAtom = Atom.family(({ environmentId, threadId }: ThreadKey) =>
    Atom.make((get) =>
      Effect.promise(() =>
        runAtomCommand(
          get.registry,
          server.getThreadInferenceRequest,
          { environmentId, input: { threadId } },
          { reportFailure: false },
        ),
      ).pipe(Effect.flatMap(settled)),
    ).pipe(Atom.withLabel(`inference-thread-request:${environmentId}:${threadId}`)),
  );

  /**
   * The memory, GPUs and free disk of the computer running this server, read while mounted and
   * kept a few minutes after. Null where the server can't report it (older servers).
   */
  const reportsComputerHardwareAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(server.configValueAtom(environmentId))?.environment.capabilities.computerHardware ===
        true,
    ),
  );
  const computerHardwareAtom = Atom.family((environmentId: EnvironmentId) =>
    // Depends on the capability alone, so a config push for anything else doesn't read it again.
    Atom.make((get) =>
      !get(reportsComputerHardwareAtom(environmentId))
        ? Effect.succeed<ComputerHardware | null>(null)
        : Effect.promise(() =>
            runAtomCommand(
              get.registry,
              server.getComputerHardware,
              { environmentId, input: {} },
              { reportFailure: false },
            ),
          ).pipe(Effect.flatMap(settled)),
    ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`computer-hardware:${environmentId}`)),
  );

  return {
    computerHardwareAtom,
    threadInferenceWaitAtom,
    hasInferenceGatewayAtom,
    environmentsWithInferenceGatewayAtom,
    inferenceUsageAtom,
    threadInferenceRequestAtom,
  };
}

/**
 * Reads the latest watchdog stop when the shell's latest run changes. Clients gate use of this
 * atom on the `inferenceWatchdog` capability, so older servers never receive the additive RPC.
 */
export function createThreadInferenceStopAtom<R, E>(server: StopServerEnvironmentAtoms<R, E>) {
  return Atom.family(
    ({
      environmentId,
      threadId,
      runKey,
    }: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly runKey: string;
    }) =>
      Atom.make((get) =>
        Effect.promise(() =>
          runAtomCommand(
            get.registry,
            server.getThreadInferenceStop,
            { environmentId, input: { threadId } },
            { reportFailure: false },
          ),
        ).pipe(Effect.flatMap(settled)),
      ).pipe(
        Atom.setIdleTTL(60_000),
        Atom.withLabel(`inference-thread-stop:${environmentId}:${threadId}:${runKey}`),
      ),
  );
}

const SETTLED_RUN: ReadonlySet<ThreadRunSummary["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

/**
 * The key to read a thread's stop under, or null while there is nothing to tell: no model server,
 * no run yet, or the latest one still going. A run that settles changes the key, so the stop is
 * read again then.
 */
export function inferenceStopRunKey(
  latestRun: ThreadRunSummary | null | undefined,
  servers: ReadonlyArray<InferenceServerSnapshot> | undefined,
) {
  return (servers?.length ?? 0) > 0 && latestRun != null && SETTLED_RUN.has(latestRun.status)
    ? `${latestRun.runId}:${latestRun.status}`
    : null;
}

const TITLES: Record<InferenceStopReason, string> = {
  loop: "Stopped a looping reply",
  "reasoning-limit": "Stopped a reply that only reasoned",
  idle: "Stopped a reply that went silent",
  "max-duration": "Stopped a run that exceeded 2 hours",
};

const WHY: Record<InferenceStopReason, string> = {
  loop: "kept repeating the same text",
  "reasoning-limit": "reasoned at length without answering",
  idle: "stopped sending anything",
  "max-duration": "exceeded the 2-hour maximum run duration",
};

/**
 * What the thread says about a stopped local reply, or null when the stop belongs to an earlier
 * run or the latest run is still going. The user moves on by sending a message: the new run hides it.
 */
export function inferenceStopNotice(input: {
  readonly stop: InferenceThreadStop | null;
  readonly latestRun: ThreadRunSummary | null | undefined;
  readonly servers: ReadonlyArray<InferenceServerSnapshot> | undefined;
}): { readonly title: string; readonly description: string } | null {
  const { stop, latestRun } = input;
  if (
    stop === null ||
    inferenceStopRunKey(latestRun, input.servers) === null ||
    latestRun?.startedAt == null ||
    Date.parse(stop.at) < Date.parse(latestRun.startedAt)
  ) {
    return null;
  }
  const server =
    input.servers?.find((candidate) => candidate.id === stop.serverId)?.displayName ??
    stop.serverId;
  return {
    title: TITLES[stop.reason],
    description: `${stop.model} on ${server} ${WHY[stop.reason]}, so Alstead Workshop stopped it and freed the model server.`,
  };
}
