import * as Haptics from "expo-haptics";
import { Pressable, View } from "react-native";
import {
  EFFORT_PRESETS,
  EFFORT_PRESET_DESCRIPTIONS,
  EFFORT_PRESET_LABELS,
  mapEffortPresetToProviderEffort,
  type EffortPreset,
} from "@t3tools/client-runtime/task-routing";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { resolveComposerEffortBridge, type ComposerEffortBridge } from "./localComputePresentation";

export { resolveComposerEffortBridge, type ComposerEffortBridge };

export interface EffortPresetPillsProps {
  readonly activePreset: EffortPreset | null;
  readonly availableEfforts?: ReadonlyArray<string>;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly onSelectPreset: (preset: EffortPreset, mappedEffort: string | null) => void;
}

export function EffortPresetPills(props: EffortPresetPillsProps) {
  return (
    <View
      accessibilityLabel="Reasoning effort preset"
      accessibilityRole="radiogroup"
      className="flex-row items-center gap-1 rounded-full border border-border-subtle bg-card p-0.5"
    >
      {EFFORT_PRESETS.map((preset) => {
        const active = props.activePreset === preset;
        const mapped = props.availableEfforts
          ? mapEffortPresetToProviderEffort(preset, props.availableEfforts)
          : null;
        return (
          <Pressable
            key={preset}
            accessibilityHint={EFFORT_PRESET_DESCRIPTIONS[preset]}
            accessibilityLabel={`${EFFORT_PRESET_LABELS[preset]} effort`}
            accessibilityRole="radio"
            accessibilityState={{
              checked: active,
              disabled: Boolean(props.disabled),
            }}
            className={cn(
              "min-h-11 android:min-h-12 justify-center rounded-full px-3 active:opacity-75",
              props.compact ? "px-2.5" : "px-3",
              active ? "bg-primary" : "bg-transparent",
              props.disabled && "opacity-45",
            )}
            disabled={props.disabled}
            onPress={() => {
              void Haptics.selectionAsync();
              props.onSelectPreset(preset, mapped);
            }}
            testID={`effort-preset-${preset.toLowerCase()}`}
          >
            <Text
              className={cn(
                "text-2xs font-t3-bold uppercase tracking-wider",
                active ? "text-primary-foreground" : "text-foreground-muted",
              )}
              numberOfLines={1}
            >
              {EFFORT_PRESET_LABELS[preset]}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
