import { StackActions, useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ScreenScrollView } from "../../components/ScreenScrollView";
import { AccountComputers } from "../cloud/AccountComputers";
import { useAlsteadAuth } from "../cloud/AlsteadAuth";
import { hasAlsteadSignIn, hasCloudPublicConfig } from "../cloud/publicConfig";

export function SettingsAuthRouteScreen() {
  const navigation = useNavigation();

  useLayoutEffect(() => {
    if (!hasAlsteadSignIn()) {
      navigation.dispatch(StackActions.replace("SettingsContent"));
    }
  }, [navigation]);

  return hasAlsteadSignIn() ? <AlsteadAccountScreen /> : null;
}

function AlsteadAccountScreen() {
  const auth = useAlsteadAuth();
  const remoteAccess = hasCloudPublicConfig();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  async function act(signOut: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      if (signOut) {
        await auth.signOut();
        setMessage("Signed out of Alstead on this device.");
      } else await auth.signIn();
    } catch (error: unknown) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to reach Alstead. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1 bg-sheet"
      contentContainerClassName="gap-5 px-5 py-6"
    >
      <Text accessibilityRole="header" className="text-2xl font-t3-bold text-foreground">
        Alstead account
      </Text>
      <Text className="text-base text-foreground">
        {auth.isSignedIn
          ? remoteAccess
            ? "You are signed in with Alstead. The computers linked to your account appear below and in Settings > Computers."
            : "You are signed in with Alstead."
          : "Sign in with your Alstead account to reach the computers linked to it from anywhere. Your AI provider stays your choice."}
      </Text>
      {auth.isSignedIn && !remoteAccess ? (
        <Text className="text-sm leading-normal text-foreground-muted">
          This build of Alstead Workshop can't reach computers over the internet yet. Connect to
          your computers on your local network with a pairing code or SSH in Settings &gt;
          Computers.
        </Text>
      ) : null}
      {!auth.isLoaded ? (
        <Text accessibilityLiveRegion="polite" className="text-base text-foreground-muted">
          Checking your account…
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: busy || !auth.isLoaded }}
        disabled={busy || !auth.isLoaded}
        onPress={() => void act(auth.isSignedIn)}
        className={
          auth.isSignedIn
            ? "min-h-12 justify-center rounded-full bg-subtle px-4 active:opacity-70 disabled:opacity-50"
            : "min-h-12 justify-center rounded-full bg-primary px-4 active:opacity-70 disabled:opacity-50"
        }
      >
        <Text
          className={
            auth.isSignedIn
              ? "text-center text-base font-t3-bold text-foreground"
              : "text-center text-base font-t3-bold text-primary-foreground"
          }
        >
          {busy ? "Please wait…" : auth.isSignedIn ? "Sign out" : "Sign in with Alstead"}
        </Text>
      </Pressable>
      {message || auth.error ? (
        <Text accessibilityLiveRegion="polite" className="text-base text-foreground">
          {message ?? auth.error}
        </Text>
      ) : null}
      {auth.isSignedIn && remoteAccess ? (
        <View collapsable={false}>
          <AccountComputers />
        </View>
      ) : null}
    </ScreenScrollView>
  );
}
