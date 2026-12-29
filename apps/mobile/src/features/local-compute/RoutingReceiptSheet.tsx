import * as Haptics from "expo-haptics";
import {
  formatRamGb,
  STAKES_CATEGORY_LABELS,
  TASK_LANE_LABELS,
} from "@alstead/client-runtime/task-routing";
import { STAKES_CATEGORIES, type StakesCategory } from "@alstead/contracts";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Switch, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { AppSheet } from "../../components/AppSheet";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type { LocalComputeController } from "./useLocalComputeController";

export interface RoutingReceiptSheetProps {
  readonly visible: boolean;
  readonly controller: LocalComputeController;
  readonly draftPrompt?: string;
  readonly hasImageAttachments?: boolean;
  readonly onClose: () => void;
  readonly onOpenLocalComputeSettings?: () => void;
}

const PRESSURE_LABELS = {
  normal: "Nominal RAM",
  warn: "Elevated RAM",
  critical: "High Memory Pressure",
} as const;

const STAKES_SAMPLE_PROMPTS: Readonly<Record<StakesCategory, string>> = {
  medical: "Review patient insulin dosing schedule and drug interaction warnings",
  safety: "Audit industrial lockout safety procedure before energizing panel",
  legal: "Check MSA indemnity and HIPAA compliance obligations before signing",
  financial: "Verify wire transfer settlement batch and tax ledger reconciliation",
  security: "Rotate production JWT signing keys and patch SSRF auth vulnerability",
  irreversible: "Drop legacy production table and purge backup snapshots permanently",
};

export function RoutingReceiptSheet(props: RoutingReceiptSheetProps) {
  const insets = useSafeAreaInsets();
  const { controller } = props;
  const { snapshot } = controller;
  const { policy, memory, loadedModels, latestReceipt, tokensPerSecond } = snapshot;
  const isAutoJev = policy.enabled && policy.mode === "auto-jev";

  const [probePrompt, setProbePrompt] = useState(
    () => props.draftPrompt?.trim() || "refactor TypeScript auth token refresh to avoid race",
  );

  useEffect(() => {
    const trimmed = props.draftPrompt?.trim();
    if (props.visible && trimmed) {
      setProbePrompt(trimmed);
    }
  }, [props.draftPrompt, props.visible]);

  if (!props.visible) return null;

  const memoryPct =
    memory.totalGb > 0 ? Math.min(100, Math.round((memory.usedGb / memory.totalGb) * 100)) : 0;

  return (
    <AppSheet title="JEV Routing & Compute" onClose={props.onClose}>
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentContainerClassName="gap-4 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 16 }}
        showsVerticalScrollIndicator={false}
      >
        {/* Memory & Telemetry Summary */}
        <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-sm font-t3-bold text-foreground">
                {memory.chip ?? memory.acceleratorLabel ?? "Desktop Local Compute"}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {memory.totalGb > 0
                  ? `${formatRamGb(memory.usedGb)} / ${formatRamGb(memory.totalGb)} (${formatRamGb(memory.availableGb)} free)`
                  : "Telemetry sync ready when computer is online"}
                {tokensPerSecond !== null ? ` · ${tokensPerSecond.toFixed(1)} tok/s` : ""}
              </Text>
            </View>
            <Pressable
              accessibilityLabel="Refresh compute telemetry"
              accessibilityRole="button"
              className="min-h-11 min-w-11 items-center justify-center rounded-full bg-card px-3 active:opacity-75"
              disabled={controller.loading}
              onPress={() => {
                void Haptics.selectionAsync();
                void controller.refresh();
              }}
            >
              {controller.loading ? (
                <AppActivityIndicator />
              ) : (
                <SymbolView name="arrow.clockwise" size={16} tintColorClassName="accent-icon" />
              )}
            </Pressable>
          </View>

          {memory.totalGb > 0 ? (
            <View className="gap-1.5">
              <View className="h-2 overflow-hidden rounded-full bg-subtle">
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
              {memory.pressure ? (
                <Text className="text-2xs text-foreground-muted">
                  {PRESSURE_LABELS[memory.pressure]} ({memoryPct}% in use)
                </Text>
              ) : null}
            </View>
          ) : null}

          {memory.advisory ? (
            <View className="rounded-xl border border-warning-border bg-warning px-3 py-2">
              <Text className="text-xs text-warning-foreground">{memory.advisory}</Text>
            </View>
          ) : null}
        </View>

        {/* JEV Policy Toggles */}
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
          <View className="min-h-12 flex-row items-center justify-between gap-3 px-4 py-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-base font-t3-medium text-foreground">Auto (JEV) Routing</Text>
              <Text className="text-xs text-foreground-muted">
                Route Quick, Code, Deep & Vision turns to the right-sized local model.
              </Text>
            </View>
            <Switch
              accessibilityLabel="Toggle Auto JEV Routing"
              disabled={!controller.canOperate || controller.busy}
              onValueChange={(next) => {
                void Haptics.selectionAsync();
                void controller.updatePolicy({
                  enabled: next,
                  mode: next ? "auto-jev" : "manual",
                });
              }}
              value={isAutoJev}
            />
          </View>

          <View className="min-h-12 flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-base font-t3-medium text-foreground">
                6-Domain Stakes Guard
              </Text>
              <Text className="text-xs text-foreground-muted">
                Keyword tripwire: sends medical, safety, legal, financial, security, or destructive
                tasks to the Deep lane.
              </Text>
            </View>
            <Switch
              accessibilityLabel="Toggle Stakes Guard"
              disabled={!controller.canOperate || controller.busy}
              onValueChange={(next) => {
                void Haptics.selectionAsync();
                void controller.updatePolicy({ stakesGuardEnabled: next });
              }}
              value={policy.stakesGuardEnabled}
            />
          </View>
        </View>

        {/* Latest Routing Receipt */}
        <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-sm font-t3-bold text-foreground">Turn Routing Receipt</Text>
            {latestReceipt ? (
              <View
                className={cn(
                  "rounded-full px-2.5 py-0.5",
                  latestReceipt.stakesTriggered ? "bg-warning" : "bg-update",
                )}
              >
                <Text
                  className={cn(
                    "text-3xs font-t3-bold uppercase",
                    latestReceipt.stakesTriggered
                      ? "text-warning-foreground"
                      : "text-update-foreground",
                  )}
                >
                  {TASK_LANE_LABELS[latestReceipt.decidedLane]} · {latestReceipt.tier}
                </Text>
              </View>
            ) : null}
          </View>

          {latestReceipt ? (
            <View className="gap-2">
              {latestReceipt.stakesTriggered ? (
                <View className="gap-1.5 rounded-xl border border-warning-border bg-warning p-3">
                  <View className="flex-row items-center gap-1.5">
                    <SymbolView
                      name="exclamationmark.shield"
                      size={15}
                      tintColorClassName="accent-warning-foreground"
                    />
                    <Text className="text-xs font-t3-bold text-warning-foreground">
                      Stakes Guard Active — Escalated to Deep / Frontier Floor
                    </Text>
                  </View>
                  <View className="flex-row flex-wrap gap-1.5">
                    {latestReceipt.stakesCategories.map((cat) => (
                      <View key={cat} className="rounded-full bg-card px-2 py-0.5">
                        <Text className="text-3xs font-t3-bold text-warning-foreground">
                          {STAKES_CATEGORY_LABELS[cat]}
                        </Text>
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}

              <View className="gap-1 rounded-xl bg-card p-3">
                <Text className="text-sm font-t3-bold text-foreground" selectable>
                  {latestReceipt.selectedModel}
                </Text>
                <Text className="text-xs text-foreground-muted">{latestReceipt.reason}</Text>
                <Text className="text-2xs tabular-nums text-foreground-tertiary">
                  {Math.round(latestReceipt.confidence * 100)}% confidence ·{" "}
                  {latestReceipt.latencyMs.toFixed(1)} ms · {latestReceipt.scorerMode} ·{" "}
                  {latestReceipt.isLocal ? "Local ($0)" : "Cloud fallback"}
                </Text>
                {latestReceipt.fallbackNote ? (
                  <Text className="text-2xs text-warning-foreground">
                    Note: {latestReceipt.fallbackNote}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : (
            <Text className="text-xs text-foreground-muted">
              No turn routed in this session yet. Preview any prompt below to inspect how JEV scores
              lanes and Stakes Guard domains.
            </Text>
          )}

          {/* Live Dry-Run Route Preview */}
          <View className="gap-2 pt-1">
            <Text className="text-2xs font-t3-medium text-foreground-muted">
              Preview JEV route for prompt:
            </Text>
            <View className="flex-row items-center gap-2">
              <TextInput
                accessibilityLabel="Prompt to preview JEV routing"
                className="min-h-11 flex-1 rounded-xl border border-input-border bg-input px-3 py-2 text-sm text-foreground"
                multiline={false}
                onChangeText={setProbePrompt}
                placeholder="Enter a prompt to test JEV…"
                value={probePrompt}
              />
              <Pressable
                accessibilityRole="button"
                className="min-h-11 android:min-h-12 justify-center rounded-xl bg-primary px-4 active:opacity-75"
                disabled={controller.busy || probePrompt.trim().length === 0}
                onPress={() => {
                  void Haptics.selectionAsync();
                  void controller.previewRoute(probePrompt, props.hasImageAttachments);
                }}
              >
                <Text className="text-xs font-t3-bold text-primary-foreground">Test</Text>
              </Pressable>
            </View>
            <View className="flex-row flex-wrap gap-1.5">
              {STAKES_CATEGORIES.map((category) => {
                const isTriggered = latestReceipt?.stakesCategories.includes(category) ?? false;
                return (
                  <Pressable
                    key={category}
                    accessibilityLabel={`Preview ${STAKES_CATEGORY_LABELS[category]} stakes guard`}
                    accessibilityRole="button"
                    className={cn(
                      "min-h-9 justify-center rounded-full border px-2.5 py-1 active:opacity-75",
                      isTriggered
                        ? "border-warning-border bg-warning"
                        : "border-border-subtle bg-card",
                    )}
                    disabled={controller.busy}
                    onPress={() => {
                      const sample = STAKES_SAMPLE_PROMPTS[category];
                      setProbePrompt(sample);
                      void Haptics.selectionAsync();
                      void controller.previewRoute(sample, props.hasImageAttachments);
                    }}
                  >
                    <Text
                      className={cn(
                        "text-3xs font-t3-medium",
                        isTriggered ? "text-warning-foreground" : "text-foreground-muted",
                      )}
                    >
                      {STAKES_CATEGORY_LABELS[category]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>

        {/* Loaded Models & 1-Click Unload */}
        <View className="gap-2.5 rounded-2xl border border-border-subtle bg-grouped-card p-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-sm font-t3-bold text-foreground">
              Loaded in RAM ({loadedModels.length})
            </Text>
            {loadedModels.length > 1 && controller.canOperate ? (
              <Pressable
                accessibilityRole="button"
                className="min-h-11 justify-center rounded-full bg-danger px-3.5 active:opacity-75"
                disabled={controller.busy}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                  void controller.unloadAllModels();
                }}
              >
                <Text className="text-xs font-t3-bold text-danger-foreground">Unload all</Text>
              </Pressable>
            ) : null}
          </View>

          {loadedModels.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              No local models currently pinned in memory.
            </Text>
          ) : (
            loadedModels.map((model) => {
              const key = `${model.serverId}:${model.modelId}`;
              const unloading = controller.unloadingKey === key;
              const vramGb = (model.sizeVramBytes ?? model.sizeBytes ?? 0) / 1024 ** 3;
              return (
                <View
                  key={key}
                  className="flex-row items-center justify-between gap-3 rounded-xl bg-card p-3"
                >
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                      {model.modelId}
                    </Text>
                    <Text className="text-2xs text-foreground-muted">
                      {vramGb > 0 ? `${vramGb.toFixed(1)} GB in memory` : "Active in memory"}
                      {model.engine ? ` · ${model.engine}` : ""}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityLabel={`Unload ${model.modelId}`}
                    accessibilityRole="button"
                    className="min-h-11 android:min-h-12 justify-center rounded-xl border border-danger-border bg-danger px-3.5 active:opacity-75"
                    disabled={!controller.canOperate || controller.busy}
                    onPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      void controller.unloadModel(model.serverId, model.modelId);
                    }}
                  >
                    {unloading ? (
                      <AppActivityIndicator colorClassName="accent-danger-foreground" />
                    ) : (
                      <Text className="text-xs font-t3-bold text-danger-foreground">Unload</Text>
                    )}
                  </Pressable>
                </View>
              );
            })
          )}
        </View>

        {props.onOpenLocalComputeSettings ? (
          <Pressable
            accessibilityRole="button"
            className="min-h-12 flex-row items-center justify-between rounded-2xl border border-border-subtle bg-grouped-card px-4 active:opacity-75"
            onPress={() => {
              void Haptics.selectionAsync();
              props.onClose();
              props.onOpenLocalComputeSettings?.();
            }}
          >
            <View className="flex-row items-center gap-2.5">
              <SymbolView name="server.rack" size={18} tintColorClassName="accent-primary-text" />
              <Text className="text-sm font-t3-bold text-foreground">
                Local Compute, JEV Lanes & $0 Benchmark
              </Text>
            </View>
            <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : null}
      </ScrollView>
    </AppSheet>
  );
}
