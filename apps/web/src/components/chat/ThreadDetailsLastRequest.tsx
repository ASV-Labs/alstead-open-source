import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatLastRequestCompact,
  formatLastRequestServer,
  formatLastRequestTiming,
  inferenceServerSnapshotName,
  lastRequestObservations,
} from "@t3tools/client-runtime/state/inference-presentation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { GaugeIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { hasInferenceGatewayAtom, threadInferenceRequestAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

interface ThreadKey {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/**
 * The thread's latest request through Workshop's gateway to a model server: prompt size, cached
 * share, timings and which server answered. Renders nothing on computers without the gateway or
 * for threads that never used it.
 */
export function ThreadDetailsLastRequest(thread: ThreadKey) {
  const hasGateway = useAtomValue(hasInferenceGatewayAtom(thread.environmentId));
  const canRead = useAtomValue(
    serverEnvironment.getThreadInferenceRequest.permissionAtom(thread.environmentId),
  );
  return hasGateway && canRead ? <LastRequestSection {...thread} /> : null;
}

function LastRequestSection({ environmentId, threadId }: ThreadKey) {
  const latestRun = useThreadShell(scopeThreadRef(environmentId, threadId))?.latestRun ?? null;
  const revision = latestRun === null ? "" : `${latestRun.runId}:${latestRun.completedAt ?? ""}`;
  const requestAtom = threadInferenceRequestAtom({ environmentId, threadId });
  const result = useAtomValue(requestAtom);
  const refresh = useAtomRefresh(requestAtom);
  // Opening details reads once; each run that starts or finishes may have made a newer request.
  const readRevision = useRef(revision);
  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    refresh();
  }, [refresh, revision]);
  const servers = useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId));
  const last = AsyncResult.getOrElse(result, () => null)?.last ?? null;
  if (last === null) return null;
  const served = formatLastRequestServer(last, (id) => inferenceServerSnapshotName(servers, id));
  return (
    <ThreadDetailsSection headingId="thread-details-last-request-heading" title="Last request">
      <div
        className={cn("flex items-start rounded-lg py-1.5", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
      >
        <GaugeIcon className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, "mt-0.5")} />
        <div className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground/80 tabular-nums">
            {formatLastRequestCompact(last)}
          </span>
          <p className="truncate text-2xs text-muted-foreground tabular-nums">
            {formatLastRequestTiming(last)}
          </p>
          <p className="truncate text-2xs text-muted-foreground">
            {last.model} · {served}
          </p>
          {lastRequestObservations(last).map((observation) => (
            <p key={observation} className="text-2xs text-muted-foreground">
              {observation}
            </p>
          ))}
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
