import { useAtomValue } from "@effect/atom-react";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { useConnectAuth } from "./AlsteadAuth";
import { hasCloudPublicConfig } from "./publicConfig";

/**
 * A link into a computer this device has not saved (an agent notification from
 * another computer on the account, say) adds that computer from the signed-in
 * account's list, so it opens through the relay without a trip to Settings.
 * Returns true while that answer is still coming: the session is restoring,
 * the account's list is loading, or the computer is being added.
 */
export function useAccountComputerForRoute(input: {
  readonly environmentId: EnvironmentId | null;
  /** The computer is already saved on this device. */
  readonly saved: boolean;
}): boolean {
  const auth = useConnectAuth();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const record =
    input.environmentId === null
      ? undefined
      : discovery.environments.get(input.environmentId)?.environment;
  const register = useAtomCommand(environmentCatalog.register, { reportFailure: false });
  const adoptedRef = useRef<EnvironmentId | null>(null);
  const [failedFor, setFailedFor] = useState<EnvironmentId | null>(null);

  useEffect(() => {
    if (input.saved || record === undefined || adoptedRef.current === record.environmentId) {
      return;
    }
    const environmentId = record.environmentId;
    adoptedRef.current = environmentId;
    void register(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({ environmentId, label: record.label }),
      }),
    ).then((result) => {
      if (result._tag !== "Success") setFailedFor(environmentId);
    });
  }, [input.saved, record, register]);

  if (
    input.saved ||
    input.environmentId === null ||
    failedFor === input.environmentId ||
    !hasCloudPublicConfig()
  ) {
    return false;
  }
  return !auth.isLoaded || discovery.refreshing || record !== undefined;
}
