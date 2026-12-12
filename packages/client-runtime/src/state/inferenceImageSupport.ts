/**
 * What a client says about whether a model server's model reads images. Unknown is not a verdict:
 * Pi and OpenCode send images to a model nobody has checked, so only a model known to read text
 * only is warned about.
 *
 * @module inferenceImageSupport
 */
import type { InferenceModelImageSupport, InferenceServerSnapshot } from "@t3tools/contracts";

// A server can swap the weights behind a model id, so a day-old check is offered again.
const IMAGE_CHECK_STALE_MS = 24 * 60 * 60_000;

/** "Reads images" or "Text only"; null while nobody knows. */
export function describeInferenceModelImages(
  image: InferenceModelImageSupport | undefined,
): string | null {
  if (image === undefined) return null;
  return image.supported ? "Reads images" : "Text only";
}

/**
 * Whether to offer the check: never run, run long enough ago that the weights may differ, or a
 * check found text only. One wrong answer about a test image marks a model text only and stops
 * images reaching it, so that verdict can always be checked again.
 */
export function inferenceImageCheckOffered(
  image: InferenceModelImageSupport | undefined,
  nowMs: number,
): boolean {
  if (image === undefined) return true;
  if (image.source !== "checked" || image.checkedAt === undefined) return false;
  if (!image.supported) return true;
  const checkedMs = Date.parse(image.checkedAt);
  return Number.isFinite(checkedMs) && nowMs - checkedMs > IMAGE_CHECK_STALE_MS;
}

export interface InferenceModelTextOnly {
  readonly serverName: string;
  readonly model: string;
}

/**
 * The selected model of an instance linked to a model server, when the server's engine or a check
 * says it reads text only. A model slug matches a listed id exactly or as `<prefix>/<id>`, which
 * is how the gateway names a linked server's models in Pi.
 */
export function inferenceModelTextOnly(input: {
  readonly serverId: string | undefined;
  readonly modelSlug: string;
  readonly snapshots: ReadonlyArray<InferenceServerSnapshot>;
}): InferenceModelTextOnly | null {
  const { serverId, modelSlug } = input;
  if (serverId === undefined || modelSlug === "") return null;
  const snapshot = input.snapshots.find((candidate) => candidate.id === serverId);
  const served = snapshot?.models.find(
    (model) => modelSlug === model.id || modelSlug.endsWith(`/${model.id}`),
  );
  if (snapshot === undefined || served?.capabilities?.image?.supported !== false) return null;
  return { serverName: snapshot.displayName, model: served.id };
}
