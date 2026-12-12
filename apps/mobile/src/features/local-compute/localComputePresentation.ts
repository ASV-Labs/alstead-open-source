import {
  DEFAULT_TASK_ROUTING_POLICY,
  type ActiveLocalModelSelection,
  type AvailableLocalModel,
  type LocalComputeTelemetrySnapshot,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RoutingReceipt,
  type TaskRoutingPolicy,
} from "@t3tools/contracts";
import {
  buildEmptyLocalComputeTelemetrySnapshot,
  findReasoningEffortDescriptor,
  inferEffortPresetFromProviderEffort,
  TASK_LANE_LABELS,
  type EffortPreset,
} from "@t3tools/client-runtime/task-routing";

const GIB = 1024 ** 3;

export interface ComposerEffortBridge {
  readonly descriptorId: string | null;
  readonly availableEfforts: ReadonlyArray<string>;
  readonly activePreset: EffortPreset | null;
  readonly supported: boolean;
}

export function resolveComposerEffortBridge(input: {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
}): ComposerEffortBridge {
  const descriptor = findReasoningEffortDescriptor(input.descriptors);
  if (!descriptor) {
    return {
      descriptorId: null,
      availableEfforts: [],
      activePreset: null,
      supported: false,
    };
  }
  const availableEfforts = descriptor.options.map((option) => option.id);
  const selected = input.options?.find((entry) => entry.id === descriptor.id)?.value;
  const currentValue =
    typeof selected === "string"
      ? selected
      : (descriptor.options.find((option) => option.isDefault)?.id ?? availableEfforts[0]);
  return {
    descriptorId: descriptor.id,
    availableEfforts,
    activePreset: inferEffortPresetFromProviderEffort(
      typeof currentValue === "string" ? currentValue : null,
      availableEfforts,
    ),
    supported: availableEfforts.length > 0,
  };
}

export function resolveJevStatusPillCopy(snapshot: LocalComputeTelemetrySnapshot): {
  readonly label: string;
  readonly stakesActive: boolean;
  readonly speedSuffix: string | null;
} {
  const { policy, latestReceipt, activeModel, tokensPerSecond } = snapshot;
  const isAutoJev = policy.enabled && policy.mode === "auto-jev";
  const stakesActive = Boolean(latestReceipt?.stakesTriggered);
  const label = isAutoJev
    ? latestReceipt
      ? `Auto · ${TASK_LANE_LABELS[latestReceipt.decidedLane]}`
      : "Auto (JEV)"
    : (activeModel?.modelId ?? "Manual compute");
  const speedSuffix =
    tokensPerSecond !== null && Number.isFinite(tokensPerSecond)
      ? `${tokensPerSecond.toFixed(tokensPerSecond < 10 ? 1 : 0)} tok/s`
      : null;
  return { label, stakesActive, speedSuffix };
}

export function resolveEffectiveLocalComputeSnapshot(input: {
  readonly liveSnapshot: LocalComputeTelemetrySnapshot | null;
  readonly policy: TaskRoutingPolicy;
  readonly activeModel: ActiveLocalModelSelection | null;
  readonly latestReceipt: RoutingReceipt | null;
  readonly availableModels: ReadonlyArray<AvailableLocalModel>;
  readonly hardwareTotalBytes?: number;
  readonly hardwareChip?: string;
  readonly hardwareUnifiedMemory?: boolean;
}): LocalComputeTelemetrySnapshot {
  if (input.liveSnapshot !== null) {
    const firstModel = input.availableModels[0] ?? input.liveSnapshot.availableModels[0];
    const hasCustomReceipt =
      input.latestReceipt !== null &&
      input.latestReceipt.receiptId !== input.liveSnapshot.latestReceipt?.receiptId;
    return {
      ...input.liveSnapshot,
      isLocal: input.liveSnapshot.isLocal || input.availableModels.length > 0,
      policy: input.policy,
      activeModel:
        input.activeModel ??
        input.liveSnapshot.activeModel ??
        (firstModel
          ? {
              serverId: firstModel.serverId,
              modelId: firstModel.modelId,
              endpoint: firstModel.baseUrl,
              ...(firstModel.engine !== undefined ? { engine: firstModel.engine } : {}),
            }
          : null),
      latestReceipt: hasCustomReceipt ? input.latestReceipt : input.liveSnapshot.latestReceipt,
      availableModels:
        input.liveSnapshot.availableModels.length > 0
          ? input.liveSnapshot.availableModels
          : input.availableModels,
    };
  }

  return buildEmptyLocalComputeTelemetrySnapshot({
    policy: input.policy ?? DEFAULT_TASK_ROUTING_POLICY,
    availableModels: input.availableModels,
    totalGb:
      input.hardwareTotalBytes !== undefined
        ? Number((input.hardwareTotalBytes / GIB).toFixed(1))
        : 0,
    ...(input.hardwareUnifiedMemory !== undefined
      ? { unifiedMemory: input.hardwareUnifiedMemory }
      : {}),
    ...(input.hardwareChip !== undefined ? { chip: input.hardwareChip } : {}),
    capturedAt: new Date().toISOString(),
  });
}
