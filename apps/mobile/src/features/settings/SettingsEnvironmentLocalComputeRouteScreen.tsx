import * as Haptics from "expo-haptics";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  formatBenchmarkSize,
  formatBenchmarkSpeed,
  formatBenchmarkTtft,
  formatRamGb,
  recommendedLanesForBenchmarkEntry,
  STAKES_CATEGORY_LABELS,
  TASK_LANE_DESCRIPTIONS,
  TASK_LANE_LABELS,
} from "@alstead/client-runtime/task-routing";
import {
  STAKES_CATEGORIES,
  TASK_LANES,
  type EnvironmentId,
  type TaskLane,
} from "@alstead/contracts";
import { useState } from "react";
import { Pressable, ScrollView, TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { deriveWindowSizeClass } from "../../lib/layout";
import { cn } from "../../lib/cn";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { useLocalComputeController } from "../local-compute/useLocalComputeController";
import { TabletopSplitLayout, useTabletopSplit } from "../layout/TabletopSplitLayout";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function SettingsEnvironmentLocalComputeRouteScreen({
  route,
}: StaticScreenProps<
  | {
      readonly environmentId?: EnvironmentId;
    }
  | undefined
>) {
  const { connectedEnvironments } = useRemoteConnections();
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    () => route.params?.environmentId ?? connectedEnvironments[0]?.environmentId ?? null,
  );
  const activeEnvironmentId =
    route.params?.environmentId ??
    selectedEnvironmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;

  return (
    <SettingsEnvironmentLocalComputeContent
      environmentId={activeEnvironmentId}
      environments={connectedEnvironments.map((e) => ({
        environmentId: e.environmentId,
        label: e.environmentLabel,
      }))}
      onSelectEnvironment={setSelectedEnvironmentId}
      lockedEnvironment={route.params?.environmentId !== undefined}
    />
  );
}

function SettingsEnvironmentLocalComputeContent(props: {
  readonly environmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly lockedEnvironment: boolean;
}) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const sizeClass = deriveWindowSizeClass(width);
  const tabletopSplit = useTabletopSplit();
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  const controller = useLocalComputeController(props.environmentId);
  const [selectedLane, setSelectedLane] = useState<TaskLane>("code");
  const [probePrompt, setProbePrompt] = useState(
    "refactor this TypeScript module and add unit tests",
  );

  const { snapshot, benchmarkResult } = controller;
  const { memory, loadedModels, availableModels, policy, latestReceipt, tokensPerSecond } =
    snapshot;
  const isAutoJev = policy.enabled && policy.mode === "auto-jev";
  const memoryPct =
    memory.totalGb > 0 ? Math.min(100, Math.round((memory.usedGb / memory.totalGb) * 100)) : 0;
  const vramPct =
    memory.vramTotalGb && memory.vramTotalGb > 0 && memory.vramUsedGb !== undefined
      ? Math.min(100, Math.round((memory.vramUsedGb / memory.vramTotalGb) * 100))
      : null;
  // Split foldable Settings panes are ~470dp wide even on >=840dp screens, so only lay out two
  // side-by-side columns when the actual ScrollView pane itself is >= 700dp wide.
  const isTwoCol = contentWidth !== null && contentWidth >= 700;
  const isWide = sizeClass !== "compact";

  const flexComputeDeck = (
    <ScrollView
      className="flex-1"
      contentContainerClassName="gap-3 px-4 py-3"
      showsVerticalScrollIndicator={false}
    >
      <View className="flex-row flex-wrap items-center gap-2">
        <Pressable
          accessibilityRole="button"
          disabled={controller.loading || !controller.canRead}
          onPress={() => {
            void Haptics.selectionAsync();
            void controller.refresh();
          }}
          className="min-h-[48px] flex-row items-center gap-1.5 rounded-full border border-border bg-subtle px-4 active:opacity-80 disabled:opacity-50"
        >
          <SymbolView name="arrow.clockwise" size={14} tintColorClassName="accent-foreground" />
          <Text className="text-xs font-t3-bold text-foreground">Refresh</Text>
        </Pressable>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: isAutoJev }}
          disabled={!controller.canOperate || controller.busy}
          onPress={() => {
            void Haptics.selectionAsync();
            void controller.updatePolicy({
              enabled: !isAutoJev,
              mode: !isAutoJev ? "auto-jev" : "manual",
            });
          }}
          className={cn(
            "min-h-[48px] flex-row items-center gap-1.5 rounded-full border px-4 active:opacity-80",
            isAutoJev ? "border-primary bg-primary" : "border-border bg-subtle",
          )}
        >
          <Text
            className={cn(
              "text-xs font-t3-bold",
              isAutoJev ? "text-primary-foreground" : "text-foreground",
            )}
          >
            Auto (JEV): {isAutoJev ? "On" : "Off"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: policy.stakesGuardEnabled }}
          disabled={!controller.canOperate || controller.busy}
          onPress={() => {
            void Haptics.selectionAsync();
            void controller.updatePolicy({
              stakesGuardEnabled: !policy.stakesGuardEnabled,
            });
          }}
          className={cn(
            "min-h-[48px] flex-row items-center gap-1.5 rounded-full border px-4 active:opacity-80",
            policy.stakesGuardEnabled ? "border-primary bg-primary" : "border-border bg-subtle",
          )}
        >
          <Text
            className={cn(
              "text-xs font-t3-bold",
              policy.stakesGuardEnabled ? "text-primary-foreground" : "text-foreground",
            )}
          >
            Stakes Guard: {policy.stakesGuardEnabled ? "On" : "Off"}
          </Text>
        </Pressable>
        {loadedModels.length > 1 && controller.canOperate ? (
          <Pressable
            accessibilityRole="button"
            disabled={controller.busy}
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              void controller.unloadAllModels();
            }}
            className="min-h-[48px] items-center justify-center rounded-full border border-danger-border bg-danger px-4 active:opacity-80"
          >
            <Text className="text-xs font-t3-bold text-danger-foreground">Unload all</Text>
          </Pressable>
        ) : null}
      </View>

      {loadedModels.length === 0 ? (
        <View className="rounded-2xl border border-border bg-screen p-4">
          <Text className="text-xs text-foreground-muted">
            No local models loaded in memory right now.
          </Text>
        </View>
      ) : (
        <View className="gap-2">
          {loadedModels.map((model) => {
            const key = `${model.serverId}:${model.modelId}`;
            const unloading = controller.unloadingKey === key;
            const vramGb = (model.sizeVramBytes ?? model.sizeBytes ?? 0) / 1024 ** 3;
            return (
              <View
                key={key}
                className="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-screen px-4 py-3"
              >
                <View className="min-w-0 flex-1">
                  <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
                    {model.modelId}
                  </Text>
                  <Text className="text-2xs text-foreground-muted">
                    {vramGb > 0 ? `${vramGb.toFixed(1)} GB in memory` : "Loaded"}
                    {model.engine ? ` · ${model.engine}` : ""}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Unload ${model.modelId}`}
                  disabled={!controller.canOperate || controller.busy}
                  onPress={() => {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    void controller.unloadModel(model.serverId, model.modelId);
                  }}
                  className="min-h-[48px] justify-center rounded-xl border border-danger-border bg-danger px-4 active:opacity-80"
                >
                  {unloading ? (
                    <AppActivityIndicator colorClassName="accent-danger-foreground" />
                  ) : (
                    <Text className="text-xs font-t3-bold text-danger-foreground">Unload</Text>
                  )}
                </Pressable>
              </View>
            );
          })}
        </View>
      )}
    </ScrollView>
  );

  const mainComputeScroll = (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{
        paddingBottom: tabletopSplit ? 16 : Math.max(insets.bottom, 20) + 20,
        width: "100%",
        maxWidth: isWide ? 1040 : 720,
        alignSelf: "center",
      }}
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== contentWidth) {
          setContentWidth(nextWidth);
        }
      }}
      showsVerticalScrollIndicator={false}
    >
      {/* Environment Selector when opened from general Settings */}
      {!props.lockedEnvironment && props.environments.length > 1 && props.environmentId ? (
        <View className="flex-row items-center justify-between gap-2">
          <Text className="text-sm font-t3-medium text-foreground-muted">Target computer</Text>
          <ControlPillMenu
            accessibilityLabel="Select computer"
            title="Computers"
            actions={props.environments.map((env) => ({
              id: env.environmentId,
              title: env.label,
              state: env.environmentId === props.environmentId ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              props.onSelectEnvironment(nativeEvent.event as EnvironmentId);
            }}
          >
            <Pressable
              accessibilityRole="button"
              className="min-h-11 flex-row items-center gap-2 rounded-full border border-border-subtle bg-grouped-card px-4 active:opacity-75"
            >
              <SymbolView name="desktopcomputer" size={16} tintColorClassName="accent-icon" />
              <Text className="text-sm font-t3-medium text-foreground">
                {props.environments.find((e) => e.environmentId === props.environmentId)?.label ??
                  "Computer"}
              </Text>
              <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </ControlPillMenu>
        </View>
      ) : null}

      {controller.errorMessage ? (
        <View className="rounded-2xl border border-danger-border bg-danger px-4 py-3">
          <Text className="text-sm text-danger-foreground">{controller.errorMessage}</Text>
        </View>
      ) : null}

      {controller.noticeMessage ? (
        <View className="rounded-2xl border border-border-subtle bg-update px-4 py-3">
          <Text className="text-sm text-update-foreground">{controller.noticeMessage}</Text>
        </View>
      ) : null}

      {!props.environmentId ? (
        <SettingsSection title="No computer connected">
          <View className="p-4">
            <Text className="text-sm text-foreground-muted">
              Pair or connect a computer running Alstead Workshop to inspect Apple Silicon Unified
              RAM or NVIDIA CUDA VRAM, unload models, and benchmark JEV lanes.
            </Text>
          </View>
        </SettingsSection>
      ) : (
        <View className={cn("gap-5", isTwoCol && "flex-row items-start")}>
          {/* Column 1: Hardware Telemetry + Loaded Models (1-Tap Unload) */}
          <View className={cn("gap-5", isTwoCol ? "min-w-0 flex-1" : "w-full")}>
            <SettingsSection
              title="Hardware & Memory"
              trailing={
                <Pressable
                  accessibilityLabel="Refresh compute telemetry"
                  accessibilityRole="button"
                  className="min-h-11 min-w-11 items-center justify-center rounded-full active:opacity-75"
                  disabled={controller.loading || !controller.canRead}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    void controller.refresh();
                  }}
                >
                  {controller.loading ? (
                    <AppActivityIndicator />
                  ) : (
                    <SymbolView name="arrow.clockwise" size={18} tintColorClassName="accent-icon" />
                  )}
                </Pressable>
              }
            >
              <View className="gap-3 p-4">
                <View className="flex-row items-center justify-between gap-2">
                  <View className="min-w-0 flex-1">
                    <Text className="text-base font-t3-bold text-foreground">
                      {memory.chip ?? memory.acceleratorLabel ?? "Local Inference Host"}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {snapshot.engine.toUpperCase()}
                      {tokensPerSecond !== null
                        ? ` · ${tokensPerSecond.toFixed(1)} tok/s live`
                        : ""}
                    </Text>
                  </View>
                  {memory.pressure ? (
                    <View
                      className={cn(
                        "rounded-full px-2.5 py-1",
                        memory.pressure === "critical"
                          ? "bg-danger"
                          : memory.pressure === "warn"
                            ? "bg-warning"
                            : "bg-card",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-3xs font-t3-bold uppercase",
                          memory.pressure === "critical"
                            ? "text-danger-foreground"
                            : memory.pressure === "warn"
                              ? "text-warning-foreground"
                              : "text-foreground-muted",
                        )}
                      >
                        {memory.pressure}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View className="gap-1.5">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-xs text-foreground-muted">
                      {memory.memoryLabel ?? (memory.unifiedMemory ? "Unified RAM" : "System RAM")}
                    </Text>
                    <Text className="text-xs font-t3-bold tabular-nums text-foreground">
                      {memory.totalGb > 0
                        ? `${formatRamGb(memory.usedGb)} / ${formatRamGb(memory.totalGb)}`
                        : controller.connected
                          ? "Awaiting telemetry…"
                          : "Offline"}
                    </Text>
                  </View>
                  {memory.totalGb > 0 ? (
                    <View className="h-2.5 overflow-hidden rounded-full bg-card">
                      <View
                        className={cn(
                          "h-full rounded-full",
                          memory.pressure === "critical"
                            ? "bg-danger-foreground"
                            : memory.pressure === "warn"
                              ? "bg-warning-foreground"
                              : "bg-primary",
                        )}
                        style={{ width: `${memoryPct}%` }}
                      />
                    </View>
                  ) : null}
                </View>

                {vramPct !== null &&
                memory.vramTotalGb !== undefined &&
                memory.vramUsedGb !== undefined ? (
                  <View className="gap-1.5 pt-1">
                    <View className="flex-row items-center justify-between">
                      <Text className="text-xs text-foreground-muted">GPU VRAM</Text>
                      <Text className="text-xs font-t3-bold tabular-nums text-foreground">
                        {formatRamGb(memory.vramUsedGb)} / {formatRamGb(memory.vramTotalGb)}
                        {memory.gpuUtilizationPercent !== undefined
                          ? ` (${Math.round(memory.gpuUtilizationPercent)}% util)`
                          : ""}
                      </Text>
                    </View>
                    <View className="h-2 overflow-hidden rounded-full bg-card">
                      <View
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${vramPct}%` }}
                      />
                    </View>
                  </View>
                ) : null}

                {memory.advisory ? (
                  <View className="rounded-xl border border-warning-border bg-warning p-3">
                    <Text className="text-xs leading-relaxed text-warning-foreground">
                      {memory.advisory}
                    </Text>
                  </View>
                ) : null}
              </View>
            </SettingsSection>

            <SettingsSection
              title={`Loaded Models (${loadedModels.length})`}
              footer="1-tap Unload sends keep_alive=0 to immediately reclaim Unified RAM or GPU VRAM."
              trailing={
                loadedModels.length > 1 && controller.canOperate ? (
                  <Pressable
                    accessibilityRole="button"
                    className="min-h-11 justify-center rounded-full bg-danger px-3 active:opacity-75"
                    disabled={controller.busy}
                    onPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      void controller.unloadAllModels();
                    }}
                  >
                    <Text className="text-xs font-t3-bold text-danger-foreground">Unload all</Text>
                  </Pressable>
                ) : undefined
              }
            >
              {loadedModels.length === 0 ? (
                <View className="p-4">
                  <Text className="text-sm text-foreground-muted">
                    No local models loaded in memory right now.
                  </Text>
                </View>
              ) : (
                loadedModels.map((model, index) => {
                  const key = `${model.serverId}:${model.modelId}`;
                  const unloading = controller.unloadingKey === key;
                  const vramGb = (model.sizeVramBytes ?? model.sizeBytes ?? 0) / 1024 ** 3;
                  return (
                    <View
                      key={key}
                      className={cn(
                        "flex-row items-center justify-between gap-3 p-4",
                        index > 0 && "border-t border-border-subtle",
                      )}
                    >
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          className="text-base font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          {model.modelId}
                        </Text>
                        <Text className="text-xs text-foreground-muted">
                          {vramGb > 0 ? `${vramGb.toFixed(1)} GB in memory` : "Loaded in memory"}
                          {model.engine ? ` · ${model.engine}` : ""}
                        </Text>
                      </View>
                      <Pressable
                        accessibilityLabel={`Unload ${model.modelId}`}
                        accessibilityRole="button"
                        className="min-h-11 android:min-h-12 justify-center rounded-xl border border-danger-border bg-danger px-4 active:opacity-75"
                        disabled={!controller.canOperate || controller.busy}
                        onPress={() => {
                          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                          void controller.unloadModel(model.serverId, model.modelId);
                        }}
                        testID={`unload-model-${model.modelId}`}
                      >
                        {unloading ? (
                          <AppActivityIndicator colorClassName="accent-danger-foreground" />
                        ) : (
                          <Text className="text-xs font-t3-bold text-danger-foreground">
                            Unload
                          </Text>
                        )}
                      </Pressable>
                    </View>
                  );
                })
              )}
            </SettingsSection>
          </View>

          {/* Column 2: JEV Policy, Lane Picker, Route Tester & $0 Benchmark */}
          <View className={cn("gap-5", isTwoCol ? "min-w-0 flex-1" : "w-full")}>
            <SettingsSection title="JEV Auto-Switching & Stakes Guard">
              <SettingsSwitchRow
                label="Auto (JEV) routing"
                subtitle="Automatically route Quick, Code, Deep & Vision turns to the optimal lane model."
                value={isAutoJev}
                disabled={!controller.canOperate || controller.busy}
                onValueChange={(next) => {
                  void controller.updatePolicy({
                    enabled: next,
                    mode: next ? "auto-jev" : "manual",
                  });
                }}
              />
              <View className="border-t border-border-subtle">
                <SettingsSwitchRow
                  label="6-Domain Stakes Guard"
                  subtitle="Keyword tripwire: sends medical, safety, legal, financial, security, or irreversible tasks to the Deep lane."
                  value={policy.stakesGuardEnabled}
                  disabled={!controller.canOperate || controller.busy}
                  onValueChange={(next) => {
                    void controller.updatePolicy({ stakesGuardEnabled: next });
                  }}
                />
              </View>
              <View className="border-t border-border-subtle">
                <SettingsSwitchRow
                  label="Local logprob confidence scorer"
                  subtitle="Re-score borderline turns locally before selecting final lane."
                  value={policy.useLocalLogprobScorer}
                  disabled={!controller.canOperate || controller.busy}
                  onValueChange={(next) => {
                    void controller.updatePolicy({ useLocalLogprobScorer: next });
                  }}
                />
              </View>
              <View className="flex-row flex-wrap gap-1.5 border-t border-border-subtle px-4 py-3">
                {STAKES_CATEGORIES.map((category) => (
                  <View key={category} className="rounded-full bg-card px-2.5 py-1">
                    <Text className="text-3xs font-t3-medium text-foreground-muted">
                      {STAKES_CATEGORY_LABELS[category]}
                    </Text>
                  </View>
                ))}
              </View>
            </SettingsSection>

            <SettingsSection title="JEV Lane Models" footer={TASK_LANE_DESCRIPTIONS[selectedLane]}>
              <View className="gap-3 p-4">
                <View className="flex-row flex-wrap gap-1.5">
                  {TASK_LANES.map((lane) => {
                    const active = selectedLane === lane;
                    return (
                      <Pressable
                        key={lane}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        className={cn(
                          "min-h-11 justify-center rounded-full px-3.5 active:opacity-75",
                          active ? "bg-primary" : "bg-card",
                        )}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          setSelectedLane(lane);
                        }}
                      >
                        <Text
                          className={cn(
                            "text-xs font-t3-bold",
                            active ? "text-primary-foreground" : "text-foreground-muted",
                          )}
                        >
                          {TASK_LANE_LABELS[lane]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {availableModels.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">
                    No local models detected on this computer yet. Start Ollama or LM Studio and
                    refresh.
                  </Text>
                ) : (
                  <View className="gap-1.5">
                    {availableModels.map((model) => {
                      const assigned = policy.laneModels[selectedLane];
                      const isLaneModel =
                        assigned?.serverId === model.serverId &&
                        assigned?.modelId === model.modelId;
                      return (
                        <Pressable
                          key={`${model.serverId}:${model.modelId}`}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: isLaneModel }}
                          className={cn(
                            "min-h-12 flex-row items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 active:opacity-80",
                            isLaneModel
                              ? "border-primary bg-update"
                              : "border-border-subtle bg-card",
                          )}
                          disabled={!controller.canOperate || controller.busy}
                          onPress={() => {
                            void Haptics.selectionAsync();
                            void controller.switchModel(
                              model.serverId,
                              model.modelId,
                              selectedLane,
                            );
                          }}
                        >
                          <View className="min-w-0 flex-1">
                            <Text
                              className="text-sm font-t3-medium text-foreground"
                              numberOfLines={1}
                            >
                              {model.modelId}
                            </Text>
                            <Text className="text-2xs text-foreground-muted">
                              {model.serverName}
                              {model.sizeBytes ? ` · ${formatBenchmarkSize(model.sizeBytes)}` : ""}
                              {model.quantization ? ` · ${model.quantization}` : ""}
                            </Text>
                          </View>
                          {isLaneModel ? (
                            <SymbolView
                              name="checkmark.circle.fill"
                              size={18}
                              tintColorClassName="accent-primary-text"
                            />
                          ) : (
                            <Text className="text-2xs font-t3-bold text-primary-text">Assign</Text>
                          )}
                        </Pressable>
                      );
                    })}
                  </View>
                )}

                {/* Quick Route Dry-Run Test */}
                <View className="gap-2 border-t border-border-subtle pt-3">
                  <Text className="text-2xs font-t3-medium text-foreground-muted">
                    Dry-run route tester
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <TextInput
                      className="min-h-11 flex-1 rounded-xl border border-input-border bg-input px-3 py-2 text-xs text-foreground"
                      onChangeText={setProbePrompt}
                      placeholder="Prompt to score…"
                      value={probePrompt}
                    />
                    <Pressable
                      accessibilityRole="button"
                      className="min-h-11 justify-center rounded-xl bg-primary px-4 active:opacity-75"
                      disabled={controller.busy || probePrompt.trim().length === 0}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        void controller.previewRoute(probePrompt);
                      }}
                    >
                      <Text className="text-xs font-t3-bold text-primary-foreground">Test</Text>
                    </Pressable>
                  </View>
                  {latestReceipt ? (
                    <View className="gap-1 rounded-xl bg-card p-3">
                      <Text className="text-xs font-t3-bold text-foreground">
                        {TASK_LANE_LABELS[latestReceipt.decidedLane]} ({latestReceipt.tier}) →{" "}
                        {latestReceipt.selectedModel}
                      </Text>
                      <Text className="text-2xs text-foreground-muted">{latestReceipt.reason}</Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </SettingsSection>

            {/* $0 Benchmark & Auto-Tuner */}
            <SettingsSection
              title="$0 Local Benchmark & Auto-Tuner"
              footer="Benchmarks strictly target local loopback endpoints ($0 cloud API cost) and unload each model afterward."
            >
              <View className="gap-3 p-4">
                <View className="flex-row flex-wrap items-center gap-2">
                  <Pressable
                    accessibilityRole="button"
                    className="min-h-12 flex-1 flex-row items-center justify-center gap-2 rounded-xl bg-primary px-4 active:opacity-80"
                    disabled={
                      !controller.canOperate ||
                      controller.benchmarking ||
                      availableModels.length === 0
                    }
                    onPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      void controller.runBenchmark();
                    }}
                    testID="local-benchmark-run-button"
                  >
                    {controller.benchmarking ? (
                      <AppActivityIndicator colorClassName="accent-primary-foreground" />
                    ) : (
                      <SymbolView
                        name="play"
                        size={15}
                        tintColorClassName="accent-primary-foreground"
                      />
                    )}
                    <Text className="text-xs font-t3-bold text-primary-foreground">
                      {controller.benchmarking ? "Benchmarking…" : "Run $0 Benchmark"}
                    </Text>
                  </Pressable>

                  {benchmarkResult ? (
                    <Pressable
                      accessibilityRole="button"
                      className="min-h-12 justify-center rounded-xl border border-border bg-card px-3.5 active:opacity-75"
                      disabled={!controller.canOperate || controller.busy}
                      onPress={() => {
                        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                        void controller.applyBenchmarkLanes();
                      }}
                      testID="local-benchmark-apply-lanes"
                    >
                      <Text className="text-xs font-t3-bold text-primary-text">
                        Apply Best to JEV Lanes
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {benchmarkResult ? (
                  <View className="gap-2">
                    <Text className="text-2xs text-foreground-muted">
                      Completed {(benchmarkResult.totalDurationMs / 1000).toFixed(1)}s · Cost $0.00
                    </Text>
                    {benchmarkResult.entries.map((entry) => {
                      const lanes = recommendedLanesForBenchmarkEntry(
                        entry,
                        benchmarkResult.recommendedLaneModels,
                      );
                      return (
                        <View
                          key={`${entry.serverId}:${entry.modelId}`}
                          className="gap-1.5 rounded-xl bg-card p-3"
                        >
                          <View className="flex-row items-center justify-between gap-2">
                            <Text
                              className="min-w-0 flex-1 text-sm font-t3-bold text-foreground"
                              numberOfLines={1}
                            >
                              {entry.modelId}
                            </Text>
                            <View
                              className={cn(
                                "rounded-full px-2 py-0.5",
                                entry.status === "ok"
                                  ? "bg-update"
                                  : entry.status === "skipped"
                                    ? "bg-warning"
                                    : "bg-danger",
                              )}
                            >
                              <Text
                                className={cn(
                                  "text-3xs font-t3-bold uppercase",
                                  entry.status === "ok"
                                    ? "text-update-foreground"
                                    : entry.status === "skipped"
                                      ? "text-warning-foreground"
                                      : "text-danger-foreground",
                                )}
                              >
                                {entry.status}
                              </Text>
                            </View>
                          </View>
                          <Text className="text-2xs tabular-nums text-foreground-muted">
                            {formatBenchmarkSize(entry.sizeBytes)} · TTFT{" "}
                            {formatBenchmarkTtft(entry.ttftMs)} ·{" "}
                            {formatBenchmarkSpeed(entry.tokensPerSecond)}
                            {entry.unloadedAfterRun ? " · Unloaded" : ""}
                          </Text>
                          {lanes.length > 0 ? (
                            <View className="flex-row flex-wrap gap-1">
                              {lanes.map((lane) => (
                                <View key={lane} className="rounded-full bg-subtle px-2 py-0.5">
                                  <Text className="text-3xs font-t3-bold text-primary-text">
                                    Best for {TASK_LANE_LABELS[lane]}
                                  </Text>
                                </View>
                              ))}
                            </View>
                          ) : null}
                          {entry.error ? (
                            <Text className="text-2xs text-danger-foreground">{entry.error}</Text>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            </SettingsSection>
          </View>
        </View>
      )}
    </ScrollView>
  );

  if (tabletopSplit && props.environmentId) {
    return (
      <SettingsScreen title="Local Compute & JEV">
        <TabletopSplitLayout
          split={tabletopSplit}
          deckLabel="Flex Compute Deck"
          upper={mainComputeScroll}
          lower={flexComputeDeck}
        />
      </SettingsScreen>
    );
  }

  return <SettingsScreen title="Local Compute & JEV">{mainComputeScroll}</SettingsScreen>;
}
