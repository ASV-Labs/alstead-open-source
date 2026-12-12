import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "dpop",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;

/**
 * Origins of the Electron renderer, packaged and dev. `alstead-workshop` is the
 * renderer's next scheme: servers accept it a release before any desktop build
 * moves to it, so a newer desktop can still reach an older remote environment.
 */
export const DESKTOP_RENDERER_ORIGINS = [
  "haven://app",
  "haven-dev://app",
  "alstead-workshop://app",
  "alstead-workshop-dev://app",
] as const;
