import type {
  EnvironmentId,
  InferenceServerSnapshot,
  ServerProvider,
  UsageSummary,
  UsageSummaryInput,
} from "@t3tools/contracts";
import { collectLocalUsageModels, isLocalUsageModel } from "@t3tools/shared/usageMerge";
import type { ModelTotals } from "@t3tools/shared/usageMerge";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Keys for the models offered by provider instances marked local, from `collectLocalUsageModels`. */
export type LocalUsageModels = ReadonlySet<string>;

const sameLocalUsageModels = (left: LocalUsageModels, right: LocalUsageModels) =>
  left.size === right.size && [...left].every((key) => right.has(key));

/**
 * Local models across the environments (ids as a JSON array), for the Usage
 * page, including runs on each environment's registered model servers that
 * count as local. Notifies only when the set changes, not on every probe.
 */
export function makeLocalUsageModelsAtom(server: {
  readonly providersValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly inferenceServersValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<InferenceServerSnapshot> | null>;
}) {
  return Atom.family((idsJson: string) =>
    Atom.make((get): LocalUsageModels => {
      const local = new Set<string>();
      for (const environmentId of JSON.parse(idsJson) as EnvironmentId[]) {
        collectLocalUsageModels(
          get(server.providersValueAtom(environmentId)) ?? [],
          local,
          get(server.inferenceServersValueAtom(environmentId)) ?? undefined,
        );
      }
      return local;
    }).pipe(
      Atom.withEquality(sameLocalUsageModels),
      Atom.withLabel(`usage:local-models:${idsJson}`),
    ),
  );
}

/** Label for a local model's cost from a price the user set. */
export const ESTIMATED_API_SPEND_LABEL = "Estimated equivalent API spend";

/**
 * How Usage shows a model's cost: "estimate" when the server priced local runs
 * from a price the user set (what the same tokens would cost from an API),
 * "local" for other local models, null for any other model. A row with real
 * spend, such as a cloud model a local one is mapped to, shows that spend.
 */
export function localUsageModelCost(
  model: Pick<ModelTotals, "provider" | "model" | "costUsd" | "estimatedCostUsd">,
  localModels: LocalUsageModels,
): "local" | "estimate" | null {
  if (model.costUsd === 0 && model.estimatedCostUsd > 0) return "estimate";
  return isLocalUsageModel(model.provider, model.model, localModels) ? "local" : null;
}

/** Offer the Cursor Keychain prompt only where a working Cursor provider could use it. */
export function needsCursorKeychainAccess(
  summary: UsageSummary | null,
  providers: readonly ServerProvider[] | null,
): boolean {
  return (
    summary?.sources.some((source) => source.action === "enableCursorKeychain") === true &&
    providers?.some((provider) => provider.driver === "cursor" && provider.status === "ready") ===
      true
  );
}

/**
 * Environments to offer the Cursor Keychain prompt in the usage summary.
 *
 * Any environment reading a Cursor account already reports that account's
 * history from every machine, so the prompt only adds duplicates there. A
 * different account on another machine stays reachable from provider settings.
 */
export function cursorKeychainAccessEnvironments<
  E extends { readonly summary: UsageSummary | null; readonly needsCursorKeychainAccess: boolean },
>(environments: readonly E[]): readonly E[] {
  const hasCursorAccount = environments.some((environment) =>
    environment.summary?.sources.some(
      (source) =>
        source.fingerprint.provider === "cursor" && source.fingerprint.hostId === "cursor.com",
    ),
  );
  return hasCursorAccount
    ? []
    : environments.filter((environment) => environment.needsCursorKeychainAccess);
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<EnvironmentId, Promise<unknown>>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
  afterPending = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined) {
    if (afterPending) {
      try {
        await pending;
      } catch {
        // The new check still needs to run if the earlier one failed.
      }
      return refreshUsageLimits(environmentId, refresh, false, true);
    }
    // Manual refresh waits for the current check; automatic refresh does not repeat it.
    return automatic ? undefined : ((await pending) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // @effect-diagnostics-next-line globalDate:off
  if (automatic && Date.now() < refreshAfter) return;
  const current = Promise.resolve()
    .then(refresh)
    .finally(() => {
      limitsRefreshes.delete(environmentId);
      // @effect-diagnostics-next-line globalDate:off
      limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
    });
  limitsRefreshes.set(environmentId, current);
  return await current;
}

/** Refresh pricing, then await each selected environment's rescan while it remains connected. */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "refreshUsageRates"
  >;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">;
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const query = server.usageSummary({ environmentId, input });
      const presentation = presentations.presentationAtom(environmentId);
      const controller = new AbortController();
      const abortWhenDisconnected = () => {
        if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
      };
      const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
      abortWhenDisconnected();
      try {
        const ratesResult = await runAtomCommand(
          registry,
          server.refreshUsageRates,
          { environmentId, input: {} },
          { reportFailure: false },
        );
        const sessionUnavailable =
          ratesResult._tag === "Failure" &&
          isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
        // Invalidate even on failure so reconnects cannot reuse the old summary.
        registry.refresh(query);
        if (sessionUnavailable || controller.signal.aborted) return;
        await executeAtomQuery(registry, query, {
          reportFailure: false,
          signal: controller.signal,
        });
      } finally {
        unsubscribe();
      }
    }),
  );
}
