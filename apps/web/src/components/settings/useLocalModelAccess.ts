import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import type { LocalModelAccess } from "./localModelSetup.logic";

/**
 * Each computer's access to Use a local model and Find server, for entry points outside Settings →
 * Inference. The permission is the discovery command's, the same one that page edits with.
 */
export function useLocalModelAccessByComputer(
  environments: ReadonlyArray<EnvironmentPresentation>,
): ReadonlyArray<
  LocalModelAccess & { readonly environmentId: EnvironmentId; readonly label: string }
> {
  return useAtomValue(
    useMemo(
      () =>
        Atom.make((get) =>
          environments.map((environment) => ({
            environmentId: environment.environmentId,
            label: environment.label,
            inferenceDiscovery:
              environment.serverConfig?.environment.capabilities.inferenceDiscovery,
            mayManageProviders: get(
              serverEnvironment.discoverInferenceServers.permissionAtom(environment.environmentId),
            ),
          })),
        ),
      [environments],
    ),
  );
}
