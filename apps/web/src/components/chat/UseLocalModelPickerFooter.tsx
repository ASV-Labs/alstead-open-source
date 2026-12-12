import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";
import { offersLocalModelInPicker } from "../settings/localModelSetup.logic";
import { InlineButton } from "../ui/button";

const offersLocalModelAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLocalModelInPicker({
      inferenceDiscovery: get(serverEnvironment.configValueAtom(environmentId))?.environment
        .capabilities.inferenceDiscovery,
      mayManageProviders: get(
        serverEnvironment.discoverInferenceServers.permissionAtom(environmentId),
      ),
      servers: get(serverEnvironment.settingsValueAtom(environmentId))?.inferenceServers,
    }),
  ),
);

/**
 * The model picker's way into Use a local model, shown only while the computer has no model server
 * yet, so it never nags once one is set up.
 */
export function UseLocalModelPickerFooter({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const offered = useAtomValue(offersLocalModelAtom(environmentId));
  const navigate = useNavigate();
  if (!offered) return null;
  return (
    <div className="shrink-0 border-t border-border/70 px-3 py-2 text-xs">
      <InlineButton
        onClick={() => {
          onOpen();
          void navigate({
            to: "/settings/local-models",
            search: { machine: environmentId, setup: "local" },
          });
        }}
      >
        Use a local model…
      </InlineButton>
    </div>
  );
}
