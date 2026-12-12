import type { EnvironmentId, InferenceServerId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { SearchIcon } from "lucide-react";
import { useMemo } from "react";

import { serverEnvironment } from "../../state/server";
import {
  inferenceServerDownNotice,
  localModelAgentProtocol,
  type InferenceServerDownNotice,
} from "../settings/localModelSetup.logic";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

interface ServerDown extends InferenceServerDownNotice {
  readonly computerLabel: string;
}

const NO_SERVER_DOWN = Atom.make<ServerDown | null>(null);

/**
 * Keyed by `[environmentId, serverId, model, driver]` as JSON. Probes publish a fresh snapshot list
 * on every check, so only a change in the result re-renders the composer.
 */
const serverDownAtom = Atom.family((key: string) => {
  const [environmentId, serverId, modelSlug, driver] = JSON.parse(key) as [
    EnvironmentId,
    InferenceServerId,
    string,
    string,
  ];
  return Atom.make((get): ServerDown | null => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.inferenceServers !== true) return null;
    const notice = inferenceServerDownNotice({
      serverId,
      modelSlug,
      protocol: localModelAgentProtocol(driver),
      inferenceDiscovery: config.environment.capabilities.inferenceDiscovery,
      mayManageProviders: get(
        serverEnvironment.discoverInferenceServers.permissionAtom(environmentId),
      ),
      servers: get(serverEnvironment.settingsValueAtom(environmentId))?.inferenceServers ?? {},
      snapshots: config.inferenceServers ?? [],
    });
    return notice === null ? null : { ...notice, computerLabel: config.environment.label };
  }).pipe(
    Atom.withEquality(
      (left: ServerDown | null, right: ServerDown | null) =>
        JSON.stringify(left) === JSON.stringify(right),
    ),
  );
});

/**
 * A notice while the selected model's linked server isn't answering and no fallback covers it, so a
 * stalled thread has a reason. Find server is offered only where it can move that server.
 */
export function useInferenceServerDownBannerItem(
  environmentId: EnvironmentId,
  serverId: InferenceServerId | undefined,
  modelSlug: string,
  driver: string | undefined,
): ComposerBannerStackItem | null {
  const down = useAtomValue(
    serverId === undefined || driver === undefined
      ? NO_SERVER_DOWN
      : serverDownAtom(JSON.stringify([environmentId, serverId, modelSlug, driver])),
  );
  const navigate = useNavigate();
  return useMemo((): ComposerBannerStackItem | null => {
    if (down === null) return null;
    return {
      id: `inference-server-down:${down.id}`,
      variant: "warning",
      priority: "notice",
      icon: <SearchIcon />,
      title: `${down.name} isn't answering`,
      description: down.canFind
        ? `If it restarted on another port, Find server looks for it on ${down.computerLabel} and moves its address there.`
        : down.mayManage
          ? "Check that it's running, or change its address in Settings → Local models."
          : `Ask someone who manages ${down.computerLabel}'s model servers to check it.`,
      ...(down.canFind
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  void navigate({
                    to: "/settings/local-models",
                    search: { machine: environmentId, find: down.id },
                  })
                }
              >
                Find server
              </Button>
            ),
          }
        : {}),
    };
  }, [down, environmentId, navigate]);
}
