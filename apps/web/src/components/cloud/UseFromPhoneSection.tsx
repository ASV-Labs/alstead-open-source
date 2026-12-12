import { AuthRelayWriteScope } from "@t3tools/contracts";
import { useState } from "react";

import { useAlsteadAuth } from "../../cloud/AlsteadAuthContext";
import { useCloudLinkStateRefreshInterval } from "../../cloud/primaryCloudLinkState";
import { resolvePhoneAppUrl } from "../../cloud/publicConfig";
import { useCloudLinkController } from "../../cloud/useCloudLinkController";
import { useClientSettings, useUpdateClientSettings } from "../../hooks/useSettings";
import { isMacPlatform } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { searchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usePhoneAccessState } from "./phoneAccessState";
import {
  keepAwakeNote,
  resolveUseFromPhoneStatus,
  phoneAccessStatusLabel,
  USE_FROM_PHONE_REFRESH_MS,
  type UseFromPhoneStatus,
} from "./useFromPhone.logic";

/** A relay-link switch that explains itself in a tooltip while it is disabled. */
export function CloudLinkSwitch({
  checked,
  disabled,
  disabledReason,
  onCheckedChange,
  ariaLabel,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly disabledReason: string | null;
  readonly onCheckedChange?: (enabled: boolean) => void;
  readonly ariaLabel: string;
}) {
  const control = (
    <Switch
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      {...(onCheckedChange ? { onCheckedChange } : {})}
    />
  );
  return disabledReason ? (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex">{control}</span>} />
      <TooltipPopup side="top">{disabledReason}</TooltipPopup>
    </Tooltip>
  ) : (
    control
  );
}

function statusDescription(status: UseFromPhoneStatus, computerNoun: string): string {
  switch (status.kind) {
    case "checking":
      return "Checking whether your phone can reach this computer.";
    case "off":
      return status.reason
        ? `${status.reason} Turn this on to reach this ${computerNoun} from the phone app again.`
        : "Reach this computer from the Alstead Workshop phone app on any network. Your projects and agents stay on this computer.";
    case "connecting":
      switch (status.phase) {
        case "linking":
          return "Linking this computer to your Alstead account.";
        case "starting":
          return `Connecting this ${computerNoun} so the phone app can reach it.`;
        case "reconnecting":
          return `Lost the connection the phone app uses to reach this ${computerNoun}. Reconnecting.`;
      }
    case "reachable":
      return `The Alstead Workshop phone app can reach this ${computerNoun} on any network while Workshop is running here.`;
    case "paused":
      return `${status.reason} This ${computerNoun} stays linked and reconnects on its own once your plan includes it.`;
    case "on":
      return `Use from your phone is on. Update Workshop on this ${computerNoun} to see whether the phone app can reach it right now.`;
    case "problem":
      return `The phone app can't reach this ${computerNoun} until this clears.`;
  }
}

function PhoneAppInstructions({ phoneAppUrl }: { readonly phoneAppUrl: string | null }) {
  const steps = (
    <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
      <li>Get the Alstead Workshop app on your phone.</li>
      <li>Sign in with the same Alstead account.</li>
      <li>Choose this computer.</li>
    </ol>
  );
  return (
    <div className="flex flex-col gap-4 px-3 pb-3 sm:flex-row sm:items-center sm:px-4">
      {phoneAppUrl ? (
        <div className="flex shrink-0 justify-center rounded-xl border border-border/60 bg-muted/30 p-3">
          <QRCodeSvg
            value={phoneAppUrl}
            size={120}
            level="M"
            marginSize={2}
            title="Scan to get the Alstead Workshop app"
          />
        </div>
      ) : null}
      <div className="min-w-0 space-y-2">
        {phoneAppUrl ? (
          <p className="text-xs text-muted-foreground">
            Scan with your phone's camera to get the app, then:
          </p>
        ) : null}
        {steps}
      </div>
    </div>
  );
}

/**
 * Settings → Connections, desktop builds with Alstead Connect. One switch links this computer
 * through the relay so the phone app can reach it anywhere, and keeps it awake while plugged in.
 */
export function UseFromPhoneSection({
  canReadRelay,
  canManageRelay,
}: {
  readonly canReadRelay: boolean;
  readonly canManageRelay: boolean;
}) {
  return (
    <SettingsSection title="Alstead account">
      {canReadRelay ? (
        <ConfiguredUseFromPhone canManageRelay={canManageRelay} />
      ) : (
        <SettingsRow
          {...searchableSetting("use-from-phone")}
          description="To change this, pair this connection with both View remote access and Manage remote access permissions."
        />
      )}
    </SettingsSection>
  );
}

function ConfiguredUseFromPhone({ canManageRelay }: { readonly canManageRelay: boolean }) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const auth = useAlsteadAuth();
  const {
    isSignedIn,
    linkState,
    managedTunnelActive,
    publishAgentActivity,
    operationError,
    reconcileCloudState,
  } = useCloudLinkController();
  const keepAwake = useClientSettings((settings) => settings.phoneKeepAwake);
  const updateClientSettings = useUpdateClientSettings();
  const keepAwakeState = usePhoneAccessState();
  const [pendingChange, setPendingChange] = useState<"on" | "off" | null>(null);
  const computerNoun =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform) ? "Mac" : "computer";
  const phoneAppUrl = resolvePhoneAppUrl();

  // The server reports tunnel health only when asked, so keep asking while this is on screen.
  useCloudLinkStateRefreshInterval(linkState.refreshQuietly, USE_FROM_PHONE_REFRESH_MS, {
    onlyWhileVisible: true,
  });

  const status = resolveUseFromPhoneStatus({
    loaded: linkState.data !== null,
    linkedForPhone: managedTunnelActive,
    tunnel: linkState.data?.managedTunnelConnection,
    turningOn: pendingChange === "on",
    operationError,
    readError: linkState.error,
    unlinkedReason: linkState.data?.unlinkedReason,
    linkRefusal: linkState.data?.linkRefusal,
  });

  const keepAwakeStatus = keepAwakeNote({ state: keepAwakeState, keepAwake, computerNoun });
  const disabledReason = !canManageRelay
    ? "This connection does not have permission to change this."
    : null;

  const setUseFromPhone = async (enabled: boolean) => {
    if (
      primaryEnvironmentId === null ||
      !readEnvironmentScope(primaryEnvironmentId, AuthRelayWriteScope)
    )
      return;
    setPendingChange(enabled ? "on" : "off");
    // Turning off keeps agent activity publishing as it was, so only the phone route goes away.
    const ok = await reconcileCloudState({ managedTunnel: enabled, publish: publishAgentActivity });
    setPendingChange(null);
    if (ok) {
      toastManager.add({
        type: "success",
        title: enabled ? "Use from your phone is on" : "Use from your phone is off",
        description: enabled
          ? "Sign in to the Alstead Workshop phone app with the same account to reach this computer."
          : "The phone app can no longer reach this computer.",
      });
    }
  };

  const signInControl = auth.isLoaded ? (
    <Button size="sm" variant="outline" onClick={auth.signIn}>
      Sign in with Alstead
    </Button>
  ) : null;

  return (
    <>
      <SettingsRow
        {...searchableSetting("use-from-phone")}
        description={
          isSignedIn || managedTunnelActive
            ? statusDescription(status, computerNoun)
            : "Sign in with Alstead to reach this computer from the Alstead Workshop phone app on any network."
        }
        status={
          isSignedIn || managedTunnelActive ? (
            <span className="text-xs text-muted-foreground">{phoneAccessStatusLabel(status)}</span>
          ) : null
        }
        control={
          !isSignedIn && !managedTunnelActive ? (
            signInControl
          ) : (
            <CloudLinkSwitch
              ariaLabel="Use from your phone"
              checked={pendingChange === null ? managedTunnelActive : pendingChange === "on"}
              disabled={
                !canManageRelay ||
                linkState.data === null ||
                linkState.isPending ||
                pendingChange !== null
              }
              disabledReason={disabledReason}
              onCheckedChange={(enabled) => void setUseFromPhone(enabled)}
            />
          )
        }
      />
      {managedTunnelActive ? (
        <>
          <PhoneAppInstructions phoneAppUrl={phoneAppUrl} />
          <SettingsRow
            {...searchableSetting("phone-keep-awake")}
            title={`Keeps this ${computerNoun} awake while plugged in`}
            description={[
              `So your phone can reach it after you walk away. On battery, this ${computerNoun} sleeps as usual.`,
              computerNoun === "Mac"
                ? "Closing a laptop's lid still puts it to sleep unless it is in clamshell mode, with power and an external display connected."
                : "Closing a laptop's lid can still put it to sleep, depending on its power settings.",
            ].join(" ")}
            status={
              keepAwakeStatus ? (
                <span className="text-xs text-muted-foreground">{keepAwakeStatus}</span>
              ) : null
            }
            control={
              <Switch
                aria-label={`Keep this ${computerNoun} awake while plugged in`}
                checked={keepAwake}
                onCheckedChange={(checked) =>
                  void updateClientSettings({ phoneKeepAwake: Boolean(checked) })
                }
              />
            }
          />
        </>
      ) : null}
    </>
  );
}
