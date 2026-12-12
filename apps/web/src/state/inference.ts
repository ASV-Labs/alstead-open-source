import {
  createInferenceAtoms,
  createThreadInferenceStopAtom,
} from "@t3tools/client-runtime/state/inference";

import { serverEnvironment } from "./server";

export const {
  computerHardwareAtom,
  threadInferenceWaitAtom,
  hasInferenceGatewayAtom,
  environmentsWithInferenceGatewayAtom,
  inferenceUsageAtom,
  threadInferenceRequestAtom,
} = createInferenceAtoms(serverEnvironment);

export const threadInferenceStopAtom = createThreadInferenceStopAtom(serverEnvironment);
