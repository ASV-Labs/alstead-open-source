import * as Haptics from "expo-haptics";
import type { LocalComputeTelemetrySnapshot } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { resolveJevStatusPillCopy } from "./localComputePresentation";

export { resolveJevStatusPillCopy };

export interface JevStatusPillProps {
  readonly snapshot: LocalComputeTelemetrySnapshot;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly compact?: boolean;
}

export function JevStatusPill(props: JevStatusPillProps) {
  const copy = resolveJevStatusPillCopy(props.snapshot);
  const loadedCount = props.snapshot.loadedModels.length;

  return (
    <Pressable
      accessibilityHint="Inspect JEV routing receipt, Stakes Guard domains, and local RAM"
      accessibilityLabel={`${copy.label}${copy.stakesActive ? ", Stakes Guard active" : ""}${copy.speedSuffix ? `, ${copy.speedSuffix}` : ""}`}
      accessibilityRole="button"
      className={cn(
        "min-h-11 android:min-h-12 flex-row items-center gap-1.5 rounded-full border px-3 active:opacity-75",
        copy.stakesActive ? "border-warning-border bg-warning" : "border-border-subtle bg-card",
        props.disabled && "opacity-45",
      )}
      disabled={props.disabled}
      onPress={() => {
        void Haptics.selectionAsync();
        props.onPress();
      }}
      testID="jev-status-pill"
    >
      <SymbolView
        name={copy.stakesActive ? "exclamationmark.shield" : "bolt.circle"}
        size={14}
        tintColorClassName={copy.stakesActive ? "accent-warning-foreground" : "accent-primary-text"}
        type="monochrome"
      />
      <Text
        className={cn(
          "max-w-[140px] text-xs font-t3-medium",
          copy.stakesActive ? "text-warning-foreground" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {copy.label}
      </Text>
      {!props.compact && copy.speedSuffix ? (
        <View className="flex-row items-center gap-1 border-l border-border-subtle pl-1.5">
          <Text
            className={cn(
              "text-2xs tabular-nums",
              copy.stakesActive ? "text-warning-foreground" : "text-foreground-muted",
            )}
          >
            {copy.speedSuffix}
          </Text>
        </View>
      ) : null}
      {!props.compact && loadedCount > 0 ? (
        <View className="rounded-full bg-subtle px-1.5 py-0.5">
          <Text className="text-3xs font-t3-bold tabular-nums text-foreground-muted">
            {loadedCount}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}
