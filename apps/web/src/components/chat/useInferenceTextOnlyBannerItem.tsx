import type { EnvironmentId, InferenceServerId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  inferenceModelTextOnly,
  type InferenceModelTextOnly,
} from "@t3tools/client-runtime/state/inference-image-support";
import { Atom } from "effect/reactivity";
import { ImageOffIcon } from "lucide-react";
import { useMemo } from "react";

import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NO_TEXT_ONLY = Atom.make<InferenceModelTextOnly | null>(null);

/**
 * Keyed by `[environmentId, serverId, model]` as JSON. Probes publish a fresh snapshot list on
 * every check, so only a change in the result re-renders the composer.
 */
const modelTextOnlyAtom = Atom.family((key: string) => {
  const [environmentId, serverId, modelSlug] = JSON.parse(key) as [
    EnvironmentId,
    InferenceServerId,
    string,
  ];
  return Atom.make((get): InferenceModelTextOnly | null =>
    inferenceModelTextOnly({
      serverId,
      modelSlug,
      snapshots: get(serverEnvironment.inferenceServersValueAtom(environmentId)) ?? [],
    }),
  ).pipe(
    Atom.withEquality(
      (left: InferenceModelTextOnly | null, right: InferenceModelTextOnly | null) =>
        JSON.stringify(left) === JSON.stringify(right),
    ),
  );
});

/**
 * A notice while an image is attached and the selected model on a linked model server is known to
 * read text only. A model nobody has checked gets the image, so it earns no notice.
 */
export function useInferenceTextOnlyBannerItem(
  environmentId: EnvironmentId,
  serverId: InferenceServerId | undefined,
  modelSlug: string,
  hasImages: boolean,
  onChooseModel: () => void,
): ComposerBannerStackItem | null {
  const textOnly = useAtomValue(
    !hasImages || serverId === undefined || modelSlug === ""
      ? NO_TEXT_ONLY
      : modelTextOnlyAtom(JSON.stringify([environmentId, serverId, modelSlug])),
  );
  return useMemo((): ComposerBannerStackItem | null => {
    if (textOnly === null) return null;
    return {
      id: `inference-text-only:${textOnly.serverName}:${textOnly.model}`,
      variant: "warning",
      priority: "notice",
      icon: <ImageOffIcon />,
      title: `${textOnly.model} reads text only`,
      description:
        "It will not see the attached image. Choose a model that reads images, or remove the image.",
      actions: (
        <Button size="xs" variant="ghost" onClick={onChooseModel}>
          Choose model
        </Button>
      ),
    };
  }, [onChooseModel, textOnly]);
}
