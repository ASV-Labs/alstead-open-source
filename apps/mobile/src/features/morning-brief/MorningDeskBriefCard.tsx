import * as Haptics from "expo-haptics";
import {
  formatMorningBriefRunHourLabel,
  resolveMorningBriefFallbackReason,
  TASK_LANE_LABELS,
} from "@t3tools/client-runtime/task-routing";
import type { MorningBriefAction } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, Switch, View, useWindowDimensions } from "react-native";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { deriveWindowSizeClass } from "../../lib/layout";
import type { MorningBriefController } from "./useMorningBriefController";

export interface MorningDeskBriefCardProps {
  readonly controller: MorningBriefController;
  readonly onSelectAction: (action: MorningBriefAction) => void;
  readonly visible?: boolean;
  readonly disabled?: boolean;
}

export function MorningDeskBriefCard(props: MorningDeskBriefCardProps) {
  const { width } = useWindowDimensions();
  const sizeClass = deriveWindowSizeClass(width);
  const [cardWidth, setCardWidth] = useState<number | null>(null);
  const [scheduleExpanded, setScheduleExpanded] = useState(false);

  if (props.visible === false || !props.controller.environmentId) return null;

  const { controller } = props;
  const { policy, latest } = controller.state;
  const isDismissed = Boolean(latest?.dismissedAt);
  const activeBrief = latest && !isDismissed ? latest : null;
  const fallbackReason = activeBrief ? resolveMorningBriefFallbackReason(activeBrief) : null;
  const effectiveWidth = cardWidth ?? (sizeClass === "compact" ? 340 : 460);
  const isTwoCol = effectiveWidth >= 380;

  const chunkPairs = <T,>(items: ReadonlyArray<T>): T[][] => {
    const step = isTwoCol ? 2 : 1;
    const rows: T[][] = [];
    for (let i = 0; i < items.length; i += step) {
      rows.push(items.slice(i, i + step));
    }
    return rows;
  };

  return (
    <View
      className="w-full max-w-[820px] self-center gap-3 rounded-3xl border border-border-subtle bg-grouped-card p-4"
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== cardWidth) {
          setCardWidth(nextWidth);
        }
      }}
      testID="morning-desk-brief-card"
    >
      {/* Header Row */}
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
          <View className="size-9 items-center justify-center rounded-2xl bg-card">
            <SymbolView name="sun.max" size={18} tintColorClassName="accent-primary-text" />
          </View>
          <View className="min-w-0 flex-1">
            <View className="flex-row items-center gap-1.5">
              <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
                Morning Desk Brief
              </Text>
              <View className="rounded-full bg-card px-2 py-0.5">
                <Text className="text-3xs font-t3-bold text-primary-text">$0 Local</Text>
              </View>
            </View>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {activeBrief
                ? activeBrief.mode === "local-llm" && activeBrief.modelUsed
                  ? `${activeBrief.modelUsed} · ${(activeBrief.durationMs / 1000).toFixed(1)}s`
                  : "Offline deterministic synthesis"
                : policy.enabled
                  ? `Scheduled ${formatMorningBriefRunHourLabel(policy.runHourLocal)} locally`
                  : "Local nightly summary disabled"}
            </Text>
          </View>
        </View>

        <View className="flex-row items-center gap-1">
          <Pressable
            accessibilityLabel="Morning brief schedule settings"
            accessibilityRole="button"
            className="min-h-11 min-w-11 items-center justify-center rounded-full bg-card active:opacity-75"
            onPress={() => {
              void Haptics.selectionAsync();
              setScheduleExpanded((prev) => !prev);
            }}
            testID="morning-brief-schedule-toggle"
          >
            <SymbolView name="gearshape" size={16} tintColorClassName="accent-icon" />
          </Pressable>
          <Pressable
            accessibilityLabel={activeBrief ? "Regenerate Morning Desk Brief" : "Run Morning Brief"}
            accessibilityRole="button"
            className="min-h-11 android:min-h-12 flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 active:opacity-80"
            disabled={props.disabled || !controller.canOperate || controller.generating}
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              void controller.generateNow(true);
            }}
            testID="morning-brief-run-now"
          >
            {controller.generating ? (
              <AppActivityIndicator colorClassName="accent-primary-foreground" />
            ) : (
              <SymbolView
                name="sparkles"
                size={14}
                tintColorClassName="accent-primary-foreground"
              />
            )}
            <Text className="text-xs font-t3-bold text-primary-foreground">
              {controller.generating ? "Running" : activeBrief ? "Refresh" : "Run now"}
            </Text>
          </Pressable>
          {activeBrief ? (
            <Pressable
              accessibilityLabel="Dismiss Morning Desk Brief"
              accessibilityRole="button"
              className="min-h-11 min-w-11 items-center justify-center rounded-full bg-card active:opacity-75"
              disabled={props.disabled || controller.busy}
              onPress={() => {
                void Haptics.selectionAsync();
                void controller.dismiss(activeBrief.briefId);
              }}
              testID="morning-brief-dismiss"
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          ) : null}
        </View>
      </View>

      {controller.errorMessage ? (
        <View className="rounded-xl border border-danger-border bg-danger px-3 py-2">
          <Text className="text-xs text-danger-foreground">{controller.errorMessage}</Text>
        </View>
      ) : null}

      {fallbackReason ? (
        <View
          className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3 py-2.5"
          testID="morning-brief-fallback-reason"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={15}
            tintColorClassName="accent-warning-foreground"
          />
          <Text className="min-w-0 flex-1 text-xs leading-relaxed text-warning-foreground">
            Offline deterministic fallback: {fallbackReason}
          </Text>
        </View>
      ) : null}

      {activeBrief ? (
        <View className="gap-3">
          <View className="gap-1">
            <Text className="text-base font-t3-bold text-foreground">{activeBrief.headline}</Text>
            <Text className="text-xs leading-relaxed text-foreground-secondary">
              {activeBrief.summary}
            </Text>
          </View>

          {activeBrief.projects.length > 0 ? (
            <View className="gap-2">
              {chunkPairs(activeBrief.projects).map((row, rowIndex) => (
                <View key={`brief-proj-row-${rowIndex}`} className="flex-row gap-2">
                  {row.map((pulse) => (
                    <View
                      key={pulse.projectId}
                      className="min-w-0 flex-1 rounded-xl border border-border-subtle bg-card px-3 py-2"
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <Text
                          className="min-w-0 flex-1 text-xs font-t3-bold text-foreground"
                          numberOfLines={1}
                        >
                          {pulse.projectName}
                        </Text>
                        <View className="flex-row items-center gap-1">
                          <SymbolView
                            name="arrow.triangle.branch"
                            size={11}
                            tintColorClassName="accent-icon-muted"
                          />
                          <Text className="text-3xs text-foreground-muted" numberOfLines={1}>
                            {pulse.branch || "detached"}
                          </Text>
                        </View>
                      </View>
                      <Text className="mt-1 text-2xs tabular-nums text-foreground-muted">
                        {pulse.commitsLast24h} commits · {pulse.dirtyFileCount} dirty ·{" "}
                        {pulse.openBoardCards} open cards
                      </Text>
                    </View>
                  ))}
                </View>
              ))}
            </View>
          ) : null}

          {activeBrief.actions.length > 0 ? (
            <View className="gap-2">
              <Text className="text-3xs font-t3-bold uppercase tracking-wider text-foreground-muted">
                Suggested actions (1 tap to prefill)
              </Text>
              <View className="gap-2">
                {chunkPairs(activeBrief.actions.slice(0, 4)).map((row, rowIndex) => (
                  <View key={`brief-action-row-${rowIndex}`} className="flex-row gap-2">
                    {row.map((action) => (
                      <Pressable
                        key={action.id}
                        accessibilityHint={action.description}
                        accessibilityLabel={`Run brief action: ${action.title}`}
                        accessibilityRole="button"
                        className={cn(
                          "min-h-12 min-w-0 flex-1 justify-between rounded-xl border border-border-subtle bg-card p-3 active:opacity-80",
                          props.disabled && "opacity-45",
                        )}
                        disabled={props.disabled}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          props.onSelectAction(action);
                        }}
                        testID={`morning-brief-action-${action.id}`}
                      >
                        <View className="flex-row items-start justify-between gap-2">
                          <Text
                            className="min-w-0 flex-1 text-xs font-t3-bold leading-snug text-foreground"
                            numberOfLines={2}
                          >
                            {action.title}
                          </Text>
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text className="text-3xs font-t3-bold uppercase text-foreground-muted">
                              {TASK_LANE_LABELS[action.lane]}
                            </Text>
                          </View>
                        </View>
                        <Text className="mt-1.5 text-2xs text-foreground-muted" numberOfLines={2}>
                          {action.description}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : (
        <View className="rounded-2xl bg-card p-3.5">
          <Text className="text-xs leading-relaxed text-foreground-muted">
            {isDismissed
              ? "Morning brief dismissed for now. Tap Refresh any time to generate a fresh $0 local summary."
              : controller.connected
                ? "Nightly local workspace brief scans recent commits, dirty files, and open cards privately on your computer ($0 cloud cost)."
                : "Connect to your computer to view or generate your $0 local Morning Desk Brief."}
          </Text>
        </View>
      )}

      {scheduleExpanded ? (
        <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-3.5">
          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-t3-medium text-foreground">
                Nightly schedule ($0 local only)
              </Text>
              <Text className="text-2xs text-foreground-muted">
                Enforces zero cloud model inference (`localOnly: true`) and optionally unloads RAM
                after run.
              </Text>
            </View>
            <Switch
              accessibilityLabel="Enable nightly Morning Desk Brief"
              disabled={!controller.canOperate || controller.busy}
              onValueChange={(enabled) => {
                void Haptics.selectionAsync();
                void controller.updatePolicy({ enabled, localOnly: true });
              }}
              value={policy.enabled}
            />
          </View>

          <View className="flex-row items-center justify-between gap-2 border-t border-border-subtle pt-3">
            <Text className="text-xs font-t3-medium text-foreground">Run hour (local clock)</Text>
            <View className="flex-row items-center gap-2">
              <Pressable
                accessibilityLabel="Earlier brief hour"
                accessibilityRole="button"
                className="min-h-11 min-w-11 items-center justify-center rounded-full bg-subtle active:opacity-75"
                disabled={!controller.canOperate || controller.busy}
                onPress={() => {
                  void Haptics.selectionAsync();
                  void controller.updatePolicy({
                    runHourLocal: (policy.runHourLocal + 23) % 24,
                    localOnly: true,
                  });
                }}
              >
                <SymbolView name="minus" size={14} tintColorClassName="accent-icon" />
              </Pressable>
              <Text className="min-w-[54px] text-center text-xs font-t3-bold tabular-nums text-foreground">
                {formatMorningBriefRunHourLabel(policy.runHourLocal)}
              </Text>
              <Pressable
                accessibilityLabel="Later brief hour"
                accessibilityRole="button"
                className="min-h-11 min-w-11 items-center justify-center rounded-full bg-subtle active:opacity-75"
                disabled={!controller.canOperate || controller.busy}
                onPress={() => {
                  void Haptics.selectionAsync();
                  void controller.updatePolicy({
                    runHourLocal: (policy.runHourLocal + 1) % 24,
                    localOnly: true,
                  });
                }}
              >
                <SymbolView name="plus" size={14} tintColorClassName="accent-icon" />
              </Pressable>
            </View>
          </View>

          <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle pt-3">
            <View className="min-w-0 flex-1">
              <Text className="text-xs font-t3-medium text-foreground">
                Auto-unload model after brief
              </Text>
              <Text className="text-2xs text-foreground-muted">
                Sends keep_alive=0 immediately after overnight generation.
              </Text>
            </View>
            <Switch
              accessibilityLabel="Auto unload model after morning brief"
              disabled={!controller.canOperate || controller.busy}
              onValueChange={(autoUnloadAfterRun) => {
                void Haptics.selectionAsync();
                void controller.updatePolicy({ autoUnloadAfterRun, localOnly: true });
              }}
              value={policy.autoUnloadAfterRun}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
