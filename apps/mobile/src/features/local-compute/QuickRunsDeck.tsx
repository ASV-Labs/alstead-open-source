import * as Haptics from "expo-haptics";
import {
  QUICK_RUN_RECIPES,
  evaluateQuickRunSelection,
  type LocalQuickRunInferenceServerRef,
  type LocalQuickRunProviderCandidate,
  type LocalQuickRunTarget,
  type QuickRunRecipe,
  type QuickRunRecipeId,
} from "@alstead/client-runtime/task-routing";
import { useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { deriveWindowSizeClass } from "../../lib/layout";

const RECIPE_ICON: Readonly<Record<QuickRunRecipeId, AppSymbolName>> = {
  "review-pr": "arrow.triangle.pull",
  "triage-bug": "stethoscope",
  "design-feature": "square.3.layers.3d",
  "private-local": { ios: "lock.shield", android: "lock" },
};

export interface QuickRunsDeckProps {
  readonly visible?: boolean;
  readonly disabled?: boolean;
  readonly providerCandidates: ReadonlyArray<LocalQuickRunProviderCandidate>;
  readonly inferenceServersById?: Readonly<Record<string, LocalQuickRunInferenceServerRef>>;
  readonly selectableTargets?: ReadonlyArray<LocalQuickRunTarget>;
  readonly hasTelemetryLocalModel?: boolean;
  readonly onApplyQuickRun: (input: {
    readonly recipe: QuickRunRecipe;
    readonly localTarget: LocalQuickRunTarget | null;
  }) => void;
  readonly onOpenLocalComputeSettings?: () => void;
}

export function QuickRunsDeck(props: QuickRunsDeckProps) {
  const { width } = useWindowDimensions();
  const sizeClass = deriveWindowSizeClass(width);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [blockedNotice, setBlockedNotice] = useState<{
    readonly title: string;
    readonly message: string;
  } | null>(null);

  if (props.visible === false) return null;

  // Measure the deck's actual pane width: a split foldable detail pane is ~470dp even when total
  // window width is >= 840dp, so base grid columns on the pane itself rather than window width.
  const effectiveWidth = containerWidth ?? (sizeClass === "compact" ? 360 : 460);
  const columnCount = effectiveWidth >= 680 ? 4 : effectiveWidth >= 300 ? 2 : 1;
  const rows: QuickRunRecipe[][] = [];
  for (let i = 0; i < QUICK_RUN_RECIPES.length; i += columnCount) {
    rows.push(QUICK_RUN_RECIPES.slice(i, i + columnCount));
  }

  const handlePress = (recipe: QuickRunRecipe) => {
    const evaluated = evaluateQuickRunSelection(
      recipe,
      props.providerCandidates,
      props.hasTelemetryLocalModel,
      {
        inferenceServersById: props.inferenceServersById,
        selectableTargets: props.selectableTargets,
      },
    );
    if (evaluated.kind === "blocked-no-local") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setBlockedNotice({
        title: evaluated.title,
        message: evaluated.message,
      });
      return;
    }
    void Haptics.selectionAsync();
    setBlockedNotice(null);
    props.onApplyQuickRun({
      recipe: evaluated.recipe,
      localTarget: evaluated.localTarget,
    });
  };

  return (
    <View
      className="w-full max-w-[820px] self-center gap-2.5 px-4"
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== containerWidth) {
          setContainerWidth(nextWidth);
        }
      }}
      testID="quick-runs-deck"
    >
      <View className="flex-row items-center justify-between px-1">
        <Text className="text-2xs font-t3-bold uppercase tracking-wider text-foreground-muted">
          Quick runs
        </Text>
        <Text className="text-2xs text-foreground-tertiary">Tap to prefill prompt & effort</Text>
      </View>

      <View className="gap-2.5">
        {rows.map((row, rowIndex) => (
          <View key={`quick-row-${rowIndex}`} className="flex-row gap-2.5">
            {row.map((recipe) => {
              const isLocalOnly = Boolean(recipe.localOnly);
              return (
                <Pressable
                  key={recipe.id}
                  accessibilityHint={recipe.description}
                  accessibilityLabel={`${recipe.title}, ${recipe.suggestedEffort} effort${isLocalOnly ? ", zero cloud model inference" : ""}`}
                  accessibilityRole="button"
                  className={cn(
                    "min-h-[84px] min-w-0 flex-1 justify-between rounded-2xl border p-3.5 active:opacity-80",
                    isLocalOnly
                      ? "border-border bg-grouped-card"
                      : "border-border-subtle bg-grouped-card",
                    props.disabled && "opacity-45",
                  )}
                  disabled={props.disabled}
                  onPress={() => handlePress(recipe)}
                  testID={`quick-run-${recipe.id}`}
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <SymbolView
                      name={RECIPE_ICON[recipe.id]}
                      size={16}
                      tintColorClassName={isLocalOnly ? "accent-primary-text" : "accent-icon"}
                      type="monochrome"
                    />
                    <View className="rounded-full bg-card px-2 py-0.5">
                      <Text className="text-3xs font-t3-bold uppercase text-foreground-muted">
                        {isLocalOnly ? "Local $0" : recipe.suggestedEffort}
                      </Text>
                    </View>
                  </View>
                  <View className="mt-2 gap-0.5">
                    <Text className="text-sm font-t3-bold text-foreground" numberOfLines={2}>
                      {recipe.title}
                    </Text>
                    <Text className="text-2xs leading-snug text-foreground-muted" numberOfLines={2}>
                      {recipe.description}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>

      {blockedNotice ? (
        <View
          accessibilityLiveRegion="polite"
          className="gap-2 rounded-2xl border border-warning-border bg-warning p-3.5"
          testID="quick-run-f04-blocked-notice"
        >
          <View className="flex-row items-start justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-start gap-2">
              <SymbolView
                name="exclamationmark.shield"
                size={18}
                tintColorClassName="accent-warning-foreground"
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-bold text-warning-foreground">
                  {blockedNotice.title}
                </Text>
                <Text className="text-xs leading-relaxed text-warning-foreground">
                  {blockedNotice.message}
                </Text>
              </View>
            </View>
            <Pressable
              accessibilityLabel="Dismiss local model notice"
              accessibilityRole="button"
              className="min-h-11 min-w-11 items-center justify-center rounded-full active:opacity-75"
              onPress={() => setBlockedNotice(null)}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-warning-foreground" />
            </Pressable>
          </View>
          {props.onOpenLocalComputeSettings ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 android:min-h-12 self-start justify-center rounded-xl bg-primary px-4 active:opacity-75"
              onPress={() => {
                void Haptics.selectionAsync();
                props.onOpenLocalComputeSettings?.();
              }}
            >
              <Text className="text-xs font-t3-bold text-primary-foreground">
                Open Local Compute Settings
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
