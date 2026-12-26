import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
} from "@alstead/contracts";
import { acpRegistryClient } from "@alstead/provider-acp-registry/client";
import { makeProviderClientRegistry } from "@alstead/provider-core/client";
import { cursorClient } from "@alstead/provider-cursor/client";
import { grokClient } from "@alstead/provider-grok/client";
import { museClient } from "@alstead/provider-muse/client";
import { openCodeClient } from "@alstead/provider-opencode/client";
import { piClient } from "@alstead/provider-pi/client";

/** The provider client definitions this web build ships, in presentation order. */
export const providerClients = makeProviderClientRegistry([
  {
    driverKind: ProviderDriverKind.make("codex"),
    label: "Codex",
    settingsSchema: CodexSettings,
  },
  {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    settingsSchema: ClaudeSettings,
  },
  cursorClient,
  grokClient,
  openCodeClient,
  ...(import.meta.env.VITE_INCLUDE_ANTIGRAVITY === false
    ? []
    : [
        {
          driverKind: ProviderDriverKind.make("antigravity"),
          label: "Antigravity",
          settingsSchema: AntigravitySettings,
        },
      ]),
  museClient,
  piClient,
  acpRegistryClient,
]);
