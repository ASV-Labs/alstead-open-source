import { isProviderDriverKind } from "@alstead/contracts";
import { acpRegistryClient } from "@alstead/provider-acp-registry/client";
import { makeProviderClientRegistry } from "@alstead/provider-core/client";
import { cursorClient } from "@alstead/provider-cursor/client";
import { grokClient } from "@alstead/provider-grok/client";
import { museClient } from "@alstead/provider-muse/client";
import { openCodeClient } from "@alstead/provider-opencode/client";
import { piClient } from "@alstead/provider-pi/client";

/** The provider client definitions this mobile build ships. */
const providerClients = makeProviderClientRegistry([
  cursorClient,
  grokClient,
  museClient,
  openCodeClient,
  piClient,
  acpRegistryClient,
]);

/** The client definition for a driver kind, or `undefined` for drivers drawn by hand. */
export function getProviderClient(driver: string | null | undefined) {
  return isProviderDriverKind(driver) ? providerClients.get(driver) : undefined;
}
