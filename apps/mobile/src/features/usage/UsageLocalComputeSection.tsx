import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  formatCachedShare,
  formatLocalComputeDistribution,
  groupLocalCompute,
  INFERENCE_PURPOSE_LABELS,
  LOCAL_COMPUTE_FOOTNOTE,
  LOCAL_COMPUTE_WINDOWS,
  LOCAL_COMPUTE_WINDOW_LABELS,
  localComputeCachedShare,
} from "@t3tools/client-runtime/state/inference-presentation";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type InferenceUsageWindow,
} from "@t3tools/contracts";
import { formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { SegmentedControl } from "../../components/SegmentedControl";
import { deriveWindowSizeClass } from "../../lib/layout";
import { environmentsWithInferenceGatewayAtom, inferenceUsageAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { SettingsSection } from "../settings/components/SettingsSection";

const WINDOW_OPTIONS = LOCAL_COMPUTE_WINDOWS.map((window) => ({
  value: window,
  label: window,
  accessibilityLabel: LOCAL_COMPUTE_WINDOW_LABELS[window],
}));

export function UsageLocalComputeSection(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly refreshGeneration: number;
}) {
  const [window, setWindow] = useState<InferenceUsageWindow>("7d");
  const { width } = useWindowDimensions();
  const sizeClass = deriveWindowSizeClass(width);
  const environmentIdsJson = JSON.stringify(
    props.environments.map((environment) => environment.environmentId),
  );
  const withGateway = useAtomValue(environmentsWithInferenceGatewayAtom(environmentIdsJson));
  const shown = props.environments.filter((environment) =>
    withGateway.includes(environment.environmentId),
  );

  if (shown.length === 0) {
    return (
      <SettingsSection title="Local compute">
        <View className="gap-2 p-4">
          <Text className="text-base font-t3-medium text-foreground">
            No local inference gateway active
          </Text>
          <Text className="text-sm text-foreground-muted">
            Connect a computer with Ollama or LM Studio configured under Computers → Local compute
            to track token throughput, prompt cache hit rates, and queue wait times here.
          </Text>
        </View>
      </SettingsSection>
    );
  }

  return (
    <View className="gap-5" testID="usage-local-compute-section">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="text-sm font-t3-medium text-foreground-muted">Local gateway window</Text>
        <SegmentedControl
          options={WINDOW_OPTIONS}
          selected={window}
          onSelect={setWindow}
          size="compact"
          className="w-36"
        />
      </View>

      {shown.map((environment) => (
        <EnvironmentLocalComputeCards
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          window={window}
          refreshGeneration={props.refreshGeneration}
          twoColumn={sizeClass !== "compact"}
        />
      ))}

      <Text className="px-2 text-xs text-foreground-tertiary">{LOCAL_COMPUTE_FOOTNOTE}</Text>
    </View>
  );
}

function EnvironmentLocalComputeCards(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly window: InferenceUsageWindow;
  readonly refreshGeneration: number;
  readonly twoColumn: boolean;
}) {
  const navigation = useNavigation();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const connected = connectedEnvironments.some(
    (entry) => entry.environmentId === props.environmentId && entry.connectionState === "connected",
  );
  const hasReadScope = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canRead = connected && hasReadScope;
  const usageAtom = inferenceUsageAtom({
    environmentId: props.environmentId,
    window: props.window,
  });
  const result = useAtomValue(usageAtom);
  const refresh = useAtomRefresh(usageAtom);
  const servers = useAtomValue(serverEnvironment.inferenceServersValueAtom(props.environmentId));
  const seenRefresh = useRef(props.refreshGeneration);

  useEffect(() => {
    if (seenRefresh.current === props.refreshGeneration) return;
    seenRefresh.current = props.refreshGeneration;
    refresh();
  }, [props.refreshGeneration, refresh]);

  const summary = AsyncResult.getOrElse(result, () => null);
  const groups = summary === null ? [] : groupLocalCompute(summary.rows, servers);

  return (
    <SettingsSection
      title={props.label}
      trailing={
        <Pressable
          accessibilityLabel={`Manage local compute on ${props.label}`}
          accessibilityRole="button"
          className="min-h-11 flex-row items-center gap-1 px-2 active:opacity-75"
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: {
                screen: "SettingsEnvironmentLocalCompute",
                params: { environmentId: props.environmentId },
              },
            })
          }
        >
          <Text className="text-xs font-t3-medium text-primary-text">Telemetry & Unload</Text>
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-primary-text" />
        </Pressable>
      }
    >
      {!canRead ? (
        <View className="p-4">
          <Text className="text-sm text-foreground-muted">
            {connected
              ? "This connection does not have permission to read local compute usage."
              : "Computer offline — connect to read local compute metrics."}
          </Text>
        </View>
      ) : summary === null ? (
        <View className="p-4">
          <Text className="text-sm text-foreground-muted">
            {result._tag === "Failure"
              ? "This computer could not report local compute usage."
              : "Loading local compute metrics…"}
          </Text>
        </View>
      ) : groups.length === 0 ? (
        <View className="p-4">
          <Text className="text-sm text-foreground-muted">
            No local requests recorded in the last {LOCAL_COMPUTE_WINDOW_LABELS[props.window]}.
          </Text>
        </View>
      ) : (
        <View className="flex-row flex-wrap">
          {groups.map((group, index) => {
            const cachedShare = localComputeCachedShare(group.totals);
            const primaryRow = group.rows[0];
            const decodeLabel = primaryRow
              ? formatLocalComputeDistribution(primaryRow.decodeTokensPerSecond, "rate")
              : "–";
            const waitLabel = primaryRow
              ? formatLocalComputeDistribution(primaryRow.queueWaitMs, "seconds")
              : "–";
            return (
              <View
                key={group.key}
                className={index === 0 ? "gap-2 p-4" : "gap-2 border-t border-border-subtle p-4"}
                style={{ width: props.twoColumn ? "50%" : "100%" }}
              >
                <View className="flex-row items-center justify-between gap-2">
                  <Text
                    className="min-w-0 flex-1 text-base font-t3-bold text-foreground"
                    numberOfLines={1}
                  >
                    {group.model}
                  </Text>
                  <Text className="text-xs text-foreground-muted">{group.serverName}</Text>
                </View>

                <View className="flex-row flex-wrap gap-x-4 gap-y-1">
                  <Text className="text-xs tabular-nums text-foreground">
                    {formatCount(group.totals.requests)} reqs
                    {group.totals.failed > 0 ? ` (${group.totals.failed} failed)` : ""}
                  </Text>
                  <Text className="text-xs tabular-nums text-foreground-muted">
                    Cache {formatCachedShare(cachedShare)}
                  </Text>
                  <Text className="text-xs tabular-nums text-foreground-muted">{decodeLabel}</Text>
                </View>

                <Text className="text-xs tabular-nums text-foreground-muted">
                  Prompt {formatTokens(group.totals.promptTokens)} · Output{" "}
                  {formatTokens(group.totals.completionTokens)} · Wait {waitLabel}
                </Text>

                {group.rows.length > 1 ? (
                  <View className="flex-row flex-wrap gap-1.5 pt-1">
                    {group.rows.map((row) => (
                      <View key={row.purpose} className="rounded-full bg-subtle px-2 py-0.5">
                        <Text className="text-3xs text-foreground-muted">
                          {INFERENCE_PURPOSE_LABELS[row.purpose]}: {formatCount(row.requests)} ·{" "}
                          {formatLocalComputeDistribution(row.decodeTokensPerSecond, "rate")}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </SettingsSection>
  );
}
