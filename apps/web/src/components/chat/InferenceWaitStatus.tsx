import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { formatThreadInferenceWait } from "@t3tools/client-runtime/state/inference-activity";

import { threadInferenceWaitAtom } from "../../state/inference";

/**
 * "Waiting for rtx · 2 ahead" while the gateway holds this thread's request for a busy model
 * server. It reads the queue the server pushes on every admission change, so it clears as soon
 * as the request starts or is cancelled.
 */
export function InferenceWaitStatus({
  threadRef,
  className,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
}) {
  const wait = useAtomValue(
    threadInferenceWaitAtom({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
    }),
  );
  if (wait === null) return null;
  return (
    <span role="status" className={className}>
      {formatThreadInferenceWait(wait)}
    </span>
  );
}
