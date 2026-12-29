import type { EnvironmentId } from "@alstead/contracts";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppSheet } from "../../components/AppSheet";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { useBoardState } from "./useBoardState";

const DEFAULT_ALSTEAD_URL = "https://alstead.asv-labs.com";

export function AlsteadBoardSyncModal(props: {
  readonly environmentId: EnvironmentId;
  readonly defaultComputerName?: string;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const board = useBoardState(props.environmentId);
  const status = board.syncStatus;
  const [alsteadUrl, setAlsteadUrl] = useState(status?.alsteadUrl ?? DEFAULT_ALSTEAD_URL);
  const [computer, setComputer] = useState(status?.computer ?? props.defaultComputerName ?? "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);

  const handleSave = async () => {
    if (busy || !alsteadUrl.trim() || !computer.trim() || !key.trim()) return;
    setBusy(true);
    try {
      const ok = await board.configureBoardSync({
        alsteadUrl: alsteadUrl.trim(),
        computer: computer.trim(),
        key: key.trim(),
      });
      if (ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setKey("");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const ok = await board.clearBoardSync();
      if (ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppSheet title="Alstead Board sync" onClose={props.onClose}>
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: 20,
          paddingBottom: Math.max(insets.bottom, 20) + 16,
          gap: 14,
        }}
      >
        <Text className="text-sm text-foreground-muted">
          Syncs this computer's Board cards and bots with your Alstead Online Board so you can
          accept or send back cards from either side.
        </Text>

        {status?.configured ? (
          <View className="gap-3 rounded-2xl border border-border bg-card p-4">
            <Text className="text-base font-t3-bold text-foreground">
              Syncing as {status.computer ?? "this computer"}
            </Text>
            <Text className="text-xs text-foreground-muted">
              Endpoint: {status.alsteadUrl ?? DEFAULT_ALSTEAD_URL}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {status.alsteadCards.length} synced Alstead Online card
              {status.alsteadCards.length === 1 ? "" : "s"}
            </Text>
            {status.lastError ? (
              <Text className="text-xs text-danger-foreground">{status.lastError}</Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleClear()}
              className="mt-1 min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-medium text-danger-foreground">
                {busy ? "Turning off…" : "Turn off Board sync"}
              </Text>
            </Pressable>
          </View>
        ) : (
          <View className="gap-3 rounded-2xl border border-border bg-card p-4">
            <View className="gap-1">
              <Text className="text-xs font-t3-bold text-foreground-muted">Alstead address</Text>
              <TextInput
                accessibilityLabel="Alstead address"
                value={alsteadUrl}
                onChangeText={setAlsteadUrl}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={DEFAULT_ALSTEAD_URL}
                className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
              />
            </View>
            <View className="gap-1">
              <Text className="text-xs font-t3-bold text-foreground-muted">Computer name</Text>
              <TextInput
                accessibilityLabel="Computer name"
                value={computer}
                onChangeText={setComputer}
                placeholder="MacBook"
                maxLength={60}
                className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
              />
            </View>
            <View className="gap-1">
              <Text className="text-xs font-t3-bold text-foreground-muted">Board sync key</Text>
              <TextInput
                accessibilityLabel="Board sync key"
                value={key}
                onChangeText={setKey}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Paste sync key from Alstead Online"
                className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
              />
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={busy || !alsteadUrl.trim() || !computer.trim() || !key.trim()}
              onPress={() => void handleSave()}
              className="mt-1 min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2.5 active:opacity-75 disabled:opacity-40"
            >
              <Text className="text-sm font-t3-bold text-primary-foreground">
                {busy ? "Connecting…" : "Turn on Board sync"}
              </Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </AppSheet>
  );
}
