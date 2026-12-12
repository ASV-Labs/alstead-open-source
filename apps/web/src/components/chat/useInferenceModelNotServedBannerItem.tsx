import type { EnvironmentId, InferenceServerId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  describeServedModels,
  inferenceModelNotServed,
  type InferenceModelNotServed,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { Atom } from "effect/reactivity";
import { CpuIcon } from "lucide-react";
import { useMemo } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NO_NOT_SERVED = Atom.make<InferenceModelNotServed | null>(null);

/**
 * Keyed by `[environmentId, serverId, model]` as JSON. Probes publish a fresh snapshot list on
 * every check, so only a change in the result re-renders the composer.
 */
const modelNotServedAtom = Atom.family((key: string) => {
  const [environmentId, serverId, modelSlug] = JSON.parse(key) as [
    EnvironmentId,
    InferenceServerId,
    string,
  ];
  return Atom.make((get): InferenceModelNotServed | null => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.inferenceServers !== true) return null;
    return inferenceModelNotServed({
      serverId,
      modelSlug,
      servers: get(serverEnvironment.settingsValueAtom(environmentId))?.inferenceServers ?? {},
      snapshots: config.inferenceServers ?? [],
    });
  }).pipe(
    Atom.withEquality(
      (left: InferenceModelNotServed | null, right: InferenceModelNotServed | null) =>
        JSON.stringify(left) === JSON.stringify(right),
    ),
  );
});

/** A notice while the selected model's linked server is up but no longer lists that model. */
export function useInferenceModelNotServedBannerItem(
  environmentId: EnvironmentId,
  serverId: InferenceServerId | undefined,
  modelSlug: string,
  onChooseModel: () => void,
): ComposerBannerStackItem | null {
  const notServed = useAtomValue(
    serverId === undefined || modelSlug === ""
      ? NO_NOT_SERVED
      : modelNotServedAtom(JSON.stringify([environmentId, serverId, modelSlug])),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshInferenceServers, {
    label: "check model server",
  });
  const canRefresh = useAtomValue(
    serverEnvironment.refreshInferenceServers.permissionAtom(environmentId),
  );
  return useMemo((): ComposerBannerStackItem | null => {
    if (notServed === null) return null;
    return {
      id: `inference-not-served:${notServed.id}:${notServed.model}`,
      variant: "warning",
      priority: "notice",
      icon: <CpuIcon />,
      title: `${notServed.name} no longer serves ${notServed.model}`,
      description: canRefresh
        ? `It serves ${describeServedModels(notServed.served)} now. Choose another model, or check again if this one is coming back.`
        : `It serves ${describeServedModels(notServed.served)} now. Choose another model.`,
      actions: (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="ghost" onClick={onChooseModel}>
            Choose model
          </Button>
          {canRefresh ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void refresh({
                  environmentId,
                  input: { id: notServed.id as InferenceServerId },
                })
              }
            >
              Check again
            </Button>
          ) : null}
        </div>
      ),
    };
  }, [canRefresh, environmentId, notServed, onChooseModel, refresh]);
}
