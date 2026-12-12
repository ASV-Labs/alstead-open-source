import { useAtomValue } from "@effect/atom-react";
import {
  AuthRelayReadScope,
  EnvironmentId,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { HttpClient } from "effect/http";
import { useCallback, useEffect, useMemo } from "react";

import { usePrimaryEnvironment } from "../state/environments";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { readPrimaryCloudLinkState, type CloudLinkTarget } from "./linkEnvironment";
import { hasCloudPublicConfig } from "./publicConfig";

const primaryCloudLinkAtomRuntime = Atom.runtime(
  Layer.effect(
    HttpClient.HttpClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, HttpClient.HttpClient)),
    ),
  ),
);

const primaryCloudLinkStateAtom = Atom.family((key: string) => {
  const target = JSON.parse(key) as CloudLinkTarget;
  return primaryCloudLinkAtomRuntime
    .atom(readPrimaryCloudLinkState({ target }))
    .pipe(
      Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`primary-cloud-link:${target.environmentId}`),
    );
});

const EMPTY_PRIMARY_CLOUD_LINK_STATE_ATOM = Atom.make(
  AsyncResult.success<EnvironmentCloudLinkStateResult | null>(null),
).pipe(Atom.keepAlive, Atom.withLabel("primary-cloud-link:null"));

function targetKey(target: CloudLinkTarget): string {
  return JSON.stringify(target);
}

// Targets whose in-flight read is a background poll. Those reads don't count as pending, so
// controls gated on a pending read don't blink every time the poll runs.
const quietRefreshes = new Set<string>();

function refreshPrimaryCloudLinkState(
  target: CloudLinkTarget | null,
  options: { readonly quiet: boolean },
): void {
  if (
    !target ||
    !readEnvironmentScope(EnvironmentId.make(target.environmentId), AuthRelayReadScope)
  ) {
    return;
  }
  const key = targetKey(target);
  const atom = primaryCloudLinkStateAtom(key);
  if (!options.quiet) {
    quietRefreshes.delete(key);
    appAtomRegistry.refresh(atom);
    return;
  }
  // A read already in flight answers the poll too.
  if (appAtomRegistry.get(atom).waiting) return;
  quietRefreshes.add(key);
  appAtomRegistry.refresh(atom);
}

export function readCachedPrimaryCloudLinkState(target: CloudLinkTarget) {
  if (!readEnvironmentScope(EnvironmentId.make(target.environmentId), AuthRelayReadScope))
    return null;
  const result = appAtomRegistry.get(primaryCloudLinkStateAtom(targetKey(target)));
  return result._tag === "Success" ? result.value : null;
}

export function usePrimaryCloudLinkState() {
  const primary = usePrimaryEnvironment();
  const canReadRelay = useEnvironmentScope(primary?.environmentId ?? null, AuthRelayReadScope);
  const target = useMemo(
    () =>
      primary?.entry.target._tag === "PrimaryConnectionTarget"
        ? {
            environmentId: primary.environmentId,
            label: primary.label,
            httpBaseUrl: primary.entry.target.httpBaseUrl,
            wsBaseUrl: primary.entry.target.wsBaseUrl,
          }
        : null,
    [primary],
  );
  // Builds without Alstead Connect have no link to read; skip the request.
  const atom =
    target && hasCloudPublicConfig() && canReadRelay
      ? primaryCloudLinkStateAtom(targetKey(target))
      : EMPTY_PRIMARY_CLOUD_LINK_STATE_ATOM;
  const result = useAtomValue(atom);
  const key = target ? targetKey(target) : null;
  if (key !== null && !result.waiting) quietRefreshes.delete(key);
  const quiet = key !== null && quietRefreshes.has(key);
  const refresh = useCallback(() => {
    refreshPrimaryCloudLinkState(target, { quiet: false });
  }, [target]);
  /** Re-reads in the background without reporting the read as pending. */
  const refreshQuietly = useCallback(() => {
    refreshPrimaryCloudLinkState(target, { quiet: true });
  }, [target]);
  let error: string | null = null;
  if (result._tag === "Failure") {
    const cause = Cause.squash(result.cause);
    error = cause instanceof Error ? cause.message : "Could not read Alstead Connect status.";
  }

  return {
    data: result._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(result)),
    error,
    isPending: result.waiting && !quiet,
    refresh,
    refreshQuietly,
    target,
  };
}

/**
 * Re-reads the link state every `intervalMs` while mounted. The link state is poll-only, so this
 * is how a tunnel that drops or a change made on another device reaches this window. With
 * `onlyWhileVisible`, a hidden window skips the reads and catches up as soon as it is shown.
 */
export function useCloudLinkStateRefreshInterval(
  refresh: () => void,
  intervalMs: number,
  options: { readonly onlyWhileVisible: boolean },
): void {
  const { onlyWhileVisible } = options;
  useEffect(() => {
    const hidden = () => onlyWhileVisible && document.visibilityState === "hidden";
    const timer = window.setInterval(() => {
      if (!hidden()) refresh();
    }, intervalMs);
    const onVisibilityChange = () => {
      if (!hidden()) refresh();
    };
    if (onlyWhileVisible) document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      if (onlyWhileVisible) document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [intervalMs, onlyWhileVisible, refresh]);
}
