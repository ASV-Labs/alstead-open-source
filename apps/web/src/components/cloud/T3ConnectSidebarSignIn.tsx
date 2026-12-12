import { useNavigate } from "@tanstack/react-router";
import { LogInIcon, UserRoundIcon } from "lucide-react";

import { useAlsteadAuth } from "../../cloud/AlsteadAuthContext";
import { hasAlsteadSignIn, hasCloudPublicConfig } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { useAccountDevicesDialog } from "./AccountDevicesDialog";

export function T3ConnectSidebarSignIn() {
  if (!hasAlsteadSignIn()) return null;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectSidebarAvatar() {
  if (!hasAlsteadSignIn()) return null;

  // The computers and mobile clients list is relay registrations, so it exists only with a relay.
  return hasCloudPublicConfig() ? <AlsteadAccountMenuWithDevices /> : <AlsteadAccountMenu />;
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn, signIn } = useAlsteadAuth();

  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={signIn}>
          <LogInIcon />
          <span>Sign in with Alstead</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function AlsteadAccountMenuWithDevices() {
  const devices = useAccountDevicesDialog();
  const navigate = useNavigate();
  // The desktop app is the computer the phone reaches; other clients have nothing to turn on.
  const openUseFromPhone = isElectron
    ? () =>
        void navigate({
          to: "/settings/connections",
          hash: "use-from-phone",
          hashScrollIntoView: false,
        })
    : null;
  return (
    <>
      <AlsteadAccountMenu openDevices={devices.open} openUseFromPhone={openUseFromPhone} />
      {devices.dialog}
    </>
  );
}

function AlsteadAccountMenu({
  openDevices = null,
  openUseFromPhone = null,
}: {
  readonly openDevices?: (() => void) | null;
  readonly openUseFromPhone?: (() => void) | null;
}) {
  const auth = useAlsteadAuth();
  if (!auth.isSignedIn) return null;
  return (
    <Menu>
      <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Alstead account" />}>
        <UserRoundIcon />
      </MenuTrigger>
      <MenuPopup align="end" side="top">
        {openUseFromPhone ? (
          <MenuItem onClick={openUseFromPhone}>Use from your phone…</MenuItem>
        ) : null}
        {openDevices ? (
          <MenuItem onClick={openDevices}>Computers and mobile clients</MenuItem>
        ) : null}
        <MenuItem onClick={auth.account}>Alstead account</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => void auth.signOut()}>Sign out</MenuItem>
      </MenuPopup>
    </Menu>
  );
}
