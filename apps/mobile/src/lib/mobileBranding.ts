export type MobileStageLabel = "Dev" | "Nightly" | null;

/**
 * Only non-production variants show a build-stage pill beside the brand lockup.
 * Production store builds display clean "Alstead".
 */
export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel {
  if (appVariant === "development") return "Dev";
  if (appVariant === "preview") return "Nightly";
  return null;
}
