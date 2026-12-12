import {
  createInferenceAtoms,
  createThreadInferenceStopAtom,
} from "@t3tools/client-runtime/state/inference";

import { serverEnvironment } from "./server";

export const {
  computerHardwareAtom,
  environmentsWithInferenceGatewayAtom,
  hasInferenceGatewayAtom,
  inferenceUsageAtom,
  threadInferenceRequestAtom,
  threadInferenceWaitAtom,
} = createInferenceAtoms(serverEnvironment);

export const threadInferenceStopAtom = createThreadInferenceStopAtom(serverEnvironment);
