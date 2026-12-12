import { useAtomValue } from "@effect/atom-react";
import { inferenceStopNotice, inferenceStopRunKey } from "@t3tools/client-runtime/state/inference";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, InferenceServerSnapshot, ThreadId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { OctagonPauseIcon } from "lucide-react";

import { threadInferenceStopAtom } from "../../state/inference";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NO_STOP = Atom.make(AsyncResult.initial<{ readonly stop: null }>());

/** Why Workshop stopped the latest local reply, plus the two ways forward. */
export function useInferenceStopBannerItem(input: {
  readonly supported: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly latestRun: ThreadRunSummary | null | undefined;
  readonly servers: ReadonlyArray<InferenceServerSnapshot> | undefined;
  readonly onContinue: () => void;
  readonly onChooseModel: () => void;
}): ComposerBannerStackItem | null {
  const { supported, environmentId, threadId, latestRun } = input;
  const runKey = inferenceStopRunKey(latestRun, input.servers);
  const result = useAtomValue(
    !supported || threadId === undefined || runKey === null
      ? NO_STOP
      : threadInferenceStopAtom({ environmentId, threadId, runKey }),
  );
  const notice = inferenceStopNotice({
    stop: AsyncResult.getOrElse(result, () => null)?.stop ?? null,
    latestRun,
    servers: input.servers,
  });
  if (notice === null || latestRun == null) return null;
  return {
    id: `inference-stop:${latestRun.runId}`,
    variant: "warning",
    priority: "urgent",
    icon: <OctagonPauseIcon />,
    title: notice.title,
    description: notice.description,
    actions: (
      <>
        <Button size="xs" variant="ghost" onClick={input.onContinue}>
          Continue
        </Button>
        <Button size="xs" variant="ghost" onClick={input.onChooseModel}>
          Choose model
        </Button>
      </>
    ),
  };
}
