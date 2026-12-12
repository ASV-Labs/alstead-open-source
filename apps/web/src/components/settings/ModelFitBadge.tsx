import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type InferenceServerModel,
  type ModelFitEstimate,
  servedModelFit,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { computerHardwareAtom } from "../../state/inference";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { describeModelFit, MODEL_FIT_BADGE_VARIANTS, MODEL_FIT_LABELS } from "./modelFit.logic";

/**
 * Whether a model a server on the computer serves fits that computer: "Fits", "Tight" or "Too big
 * for this computer", with the estimate behind it in a tooltip. Renders nothing for a server on
 * another computer, a model whose size the server doesn't report, or a computer that can't say
 * what hardware it has.
 */
export function ModelFitBadge({
  environmentId,
  model,
  engine,
  onThisComputer,
}: {
  readonly environmentId: EnvironmentId;
  readonly model: InferenceServerModel;
  readonly engine: string | undefined;
  /** The server runs on the computer whose hardware is read; anything else is unknown hardware. */
  readonly onThisComputer: boolean;
}) {
  const hardware = AsyncResult.getOrElse(
    useAtomValue(computerHardwareAtom(environmentId)),
    () => null,
  );
  if (!onThisComputer || hardware === null) return null;
  const estimate = servedModelFit(model, engine, hardware);
  if (estimate === undefined) return null;
  return <ModelFitLabel estimate={estimate} description={describeModelFit(estimate, hardware)} />;
}

export function ModelFitLabel({
  estimate,
  description,
}: {
  readonly estimate: ModelFitEstimate;
  readonly description: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant={MODEL_FIT_BADGE_VARIANTS[estimate.verdict]}
            size="sm"
            aria-label={`${MODEL_FIT_LABELS[estimate.verdict]}. ${description}`}
          />
        }
      >
        {MODEL_FIT_LABELS[estimate.verdict]}
      </TooltipTrigger>
      <TooltipPopup side="top">{description}</TooltipPopup>
    </Tooltip>
  );
}
