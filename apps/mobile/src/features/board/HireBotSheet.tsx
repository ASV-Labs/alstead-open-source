import {
  AGENT_FACE_COLORS,
  AGENT_FACE_SHAPES,
  AGENT_TEMPLATES,
  AGENT_TEMPLATE_GROUPS,
  FEATURED_TEMPLATE_KEYS,
  templateInstructions,
  type AgentTemplate,
} from "@alstead/client-runtime/agent-templates";
import {
  ProviderInstanceId,
  type Agent,
  type AgentBoardMutation,
  type AgentFaceShape,
  type AgentPermissionMode,
  type EnvironmentId,
  type ProjectId,
} from "@alstead/contracts";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, Switch, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppSheet } from "../../components/AppSheet";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import type { EnvironmentProject } from "@alstead/client-runtime/state/shell";
import { AgentFace } from "./AgentFace";
import { BOARD_PERMISSION_MODE_DESCRIPTIONS, BOARD_PERMISSION_MODE_LABELS } from "./boardLogic";

const MODES: ReadonlyArray<AgentPermissionMode> = ["approval-required", "auto", "full-access"];
const STEPS = ["Template", "Face", "Brain", "Asking"] as const;

const BLANK_TEMPLATE: AgentTemplate = {
  key: "blank",
  group: "starter",
  name: "",
  role: "",
  description: "Name them and write the job yourself.",
  category: "Work & operations",
  mode: "auto",
  face: { shape: "blob", color: AGENT_FACE_COLORS[0] },
  grokBotUrl: null,
};

export function HireBotSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly editingAgent?: Agent | null;
  readonly initialTemplateKey?: string | null;
  readonly initialShowAllTemplates?: boolean;
  readonly onMutate: (input: AgentBoardMutation) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const config = useEnvironmentServerConfig(props.environmentId);
  const editing = props.editingAgent ?? null;
  const initialTemplate = editing
    ? (AGENT_TEMPLATES.find((t) => t.key === editing.templateKey) ?? BLANK_TEMPLATE)
    : (AGENT_TEMPLATES.find((t) => t.key === props.initialTemplateKey) ?? null);

  const [step, setStep] = useState<number>(editing || initialTemplate ? 1 : 0);
  const [showAllTemplates, setShowAllTemplates] = useState(Boolean(props.initialShowAllTemplates));
  const [template, setTemplate] = useState<AgentTemplate>(initialTemplate ?? BLANK_TEMPLATE);
  const [name, setName] = useState(editing?.name ?? initialTemplate?.name ?? "");
  const [job, setJob] = useState(editing?.job ?? initialTemplate?.role ?? "");
  const [instructions, setInstructions] = useState(
    editing?.instructions ??
      (initialTemplate && initialTemplate.key !== "blank"
        ? templateInstructions(initialTemplate)
        : ""),
  );
  const [showInstructions, setShowInstructions] = useState(Boolean(editing?.instructions));
  const [shape, setShape] = useState<AgentFaceShape>(
    editing?.face.shape ?? initialTemplate?.face.shape ?? "blob",
  );
  const [color, setColor] = useState<string>(
    editing?.face.color ?? initialTemplate?.face.color ?? AGENT_FACE_COLORS[0],
  );
  const [mode, setMode] = useState<AgentPermissionMode>(
    editing?.defaultPermissionMode ?? initialTemplate?.mode ?? "auto",
  );
  const [autoPickup, setAutoPickup] = useState<boolean>(editing?.autoPickup ?? false);
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlyArray<ProjectId>>(
    editing ? editing.projectIds : props.projects.map((p) => p.id),
  );
  const [saving, setSaving] = useState(false);

  const fallbackSelection = useMemo(() => {
    const firstModel = config?.providers.find((provider) => provider.models.length > 0);
    return (
      editing?.modelSelection ??
      config?.settings.defaultModelSelection ??
      (firstModel
        ? {
            instanceId: firstModel.instanceId,
            model: firstModel.models[0]!.slug,
          }
        : null)
    );
  }, [config, editing]);

  const [modelSelection, setModelSelection] = useState(fallbackSelection);
  const resolvedSelection = modelSelection ?? fallbackSelection;

  const modelOptions = useMemo(
    () =>
      buildModelOptions(
        config,
        resolvedSelection,
        undefined,
        selectedProjectIds[0] ?? props.projects[0]?.id ?? null,
      ),
    [config, resolvedSelection, selectedProjectIds, props.projects],
  );
  const providerGroups = useMemo(() => groupByProvider(modelOptions), [modelOptions]);

  const featuredTemplates = useMemo(
    () =>
      AGENT_TEMPLATES.filter((t) => (FEATURED_TEMPLATE_KEYS as readonly string[]).includes(t.key)),
    [],
  );

  const pickTemplate = (next: AgentTemplate) => {
    void Haptics.selectionAsync();
    setTemplate(next);
    setName(next.name);
    setJob(next.role);
    setShape(next.face.shape);
    setColor(next.face.color);
    setMode(next.mode);
    setInstructions(next.key === "blank" ? "" : templateInstructions(next));
    setStep(1);
  };

  const toggleProject = (projectId: ProjectId) => {
    void Haptics.selectionAsync();
    setSelectedProjectIds((current) =>
      current.includes(projectId)
        ? current.length > 1
          ? current.filter((id) => id !== projectId)
          : current
        : [...current, projectId],
    );
  };

  const effectiveInstanceId =
    resolvedSelection?.instanceId ??
    config?.providers[0]?.instanceId ??
    ProviderInstanceId.make("codex");
  const effectiveModel = resolvedSelection?.model ?? modelOptions[0]?.selection.model ?? "";

  const canAdvance =
    step === 1
      ? name.trim().length > 0 && job.trim().length > 0
      : step === 2
        ? effectiveModel.trim().length > 0
        : true;

  const handleSubmit = async () => {
    if (saving || !name.trim() || !job.trim() || !effectiveModel.trim()) return;
    setSaving(true);
    try {
      const ok = await props.onMutate({
        type: "upsertAgent",
        input: {
          ...(editing ? { id: editing.id } : {}),
          name: name.trim(),
          job: job.trim(),
          instructions,
          face: {
            shape,
            color,
            ...(editing?.face.imageUrl ? { imageUrl: editing.face.imageUrl } : {}),
          },
          modelSelection: {
            instanceId: effectiveInstanceId,
            model: effectiveModel.trim(),
            ...(resolvedSelection?.options ? { options: resolvedSelection.options } : {}),
          },
          defaultPermissionMode: mode,
          projectIds: [...selectedProjectIds],
          autoPickup,
          templateKey: editing
            ? editing.templateKey
            : template.key === "blank"
              ? null
              : template.key,
        },
      });
      if (ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        props.onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const confirmRetire = () => {
    if (!editing) return;
    Alert.alert(
      `Retire ${editing.name}?`,
      `${editing.name} will stop picking up cards. Existing threads stay in history.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Retire",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setSaving(true);
              try {
                const ok = await props.onMutate({
                  type: "retireAgent",
                  input: { id: editing.id },
                });
                if (ok) props.onClose();
              } finally {
                setSaving(false);
              }
            })();
          },
        },
      ],
    );
  };

  return (
    <AppSheet
      title={editing ? `Edit ${editing.name}` : "Hire a bot"}
      detents={[0.88]}
      onClose={props.onClose}
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 24) + 96,
          gap: 16,
        }}
      >
        {/* Progress header + live avatar preview */}
        <View className="flex-row items-center gap-3 rounded-2xl border border-border bg-card p-3.5">
          <AgentFace face={{ shape, color }} size={48} />
          <View className="min-w-0 flex-1">
            <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
              {name.trim() || "New bot"}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {job.trim() || "One-line role"}
            </Text>
            <Text className="mt-0.5 text-2xs text-foreground-muted">
              Step {step + 1} of 4 · {STEPS[step]}
            </Text>
          </View>
          {editing ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Retire ${editing.name}`}
              onPress={confirmRetire}
              className="min-h-10 items-center justify-center rounded-full bg-subtle px-3 py-1.5 active:opacity-75"
            >
              <Text className="text-xs font-t3-medium text-danger-foreground">Retire</Text>
            </Pressable>
          ) : null}
        </View>

        {step === 0 ? (
          <View className="gap-4">
            {(showAllTemplates
              ? AGENT_TEMPLATE_GROUPS.map((group) => ({
                  key: group.key,
                  title: group.title,
                  note: group.note,
                  templates: AGENT_TEMPLATES.filter((t) => t.group === group.key),
                }))
              : [
                  {
                    key: "featured",
                    title: "Featured team",
                    note: "ready with working instructions & guardrails",
                    templates: featuredTemplates,
                  },
                ]
            ).map((section) => (
              <View key={section.key} className="gap-2">
                <View>
                  <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                    {section.title}
                  </Text>
                  <Text className="text-xs text-foreground-muted">{section.note}</Text>
                </View>
                <View className="gap-2">
                  {section.templates.map((item) => (
                    <Pressable
                      key={item.key}
                      accessibilityRole="button"
                      onPress={() => pickTemplate(item)}
                      className="flex-row items-start gap-3 rounded-2xl border border-border bg-card p-3.5 active:opacity-80"
                    >
                      <AgentFace face={item.face} size={34} />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <View className="flex-row items-center justify-between gap-2">
                          <Text
                            className="flex-1 text-sm font-t3-bold text-foreground"
                            numberOfLines={2}
                          >
                            {item.name} · {item.role}
                          </Text>
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text className="text-2xs font-t3-medium text-foreground-muted">
                              {BOARD_PERMISSION_MODE_LABELS[item.mode]}
                            </Text>
                          </View>
                        </View>
                        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                          {item.description}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                </View>
              </View>
            ))}

            <Pressable
              accessibilityRole="button"
              onPress={() => pickTemplate(BLANK_TEMPLATE)}
              className="rounded-2xl border border-dashed border-border bg-card p-4 active:opacity-80"
            >
              <Text className="text-sm font-t3-bold text-foreground">Start blank</Text>
              <Text className="mt-0.5 text-xs text-foreground-muted">
                Name your bot and write custom instructions yourself.
              </Text>
            </Pressable>

            {!showAllTemplates ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowAllTemplates(true)}
                className="min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-80"
              >
                <Text className="text-xs font-t3-bold text-primary">
                  Browse all {AGENT_TEMPLATES.length} templates
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {step === 1 ? (
          <View className="gap-4">
            <View className="gap-2">
              <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                Face shape & color
              </Text>
              <View className="flex-row flex-wrap items-center gap-2">
                {AGENT_FACE_SHAPES.map((candidate) => (
                  <Pressable
                    key={candidate}
                    accessibilityRole="button"
                    accessibilityLabel={`${candidate} face`}
                    accessibilityState={{ selected: candidate === shape }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setShape(candidate);
                    }}
                    className={cn(
                      "h-12 w-12 items-center justify-center rounded-2xl border",
                      candidate === shape ? "border-primary bg-subtle" : "border-border bg-card",
                    )}
                  >
                    <AgentFace face={{ shape: candidate, color }} size={28} />
                  </Pressable>
                ))}
              </View>
              <View className="mt-1 flex-row flex-wrap items-center gap-2.5">
                {AGENT_FACE_COLORS.map((swatch) => (
                  <Pressable
                    key={swatch}
                    accessibilityRole="button"
                    accessibilityLabel={`Color ${swatch}`}
                    accessibilityState={{ selected: swatch === color }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setColor(swatch);
                    }}
                    className={cn(
                      "h-9 w-9 items-center justify-center rounded-full border-2",
                      swatch === color ? "border-foreground" : "border-transparent",
                    )}
                    style={{ backgroundColor: swatch }}
                  />
                ))}
              </View>
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-t3-bold text-foreground-muted">Name</Text>
              <TextInput
                accessibilityLabel="Bot name"
                placeholder="A short human name works best"
                value={name}
                onChangeText={setName}
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground"
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-t3-bold text-foreground-muted">Job, in one line</Text>
              <TextInput
                accessibilityLabel="Bot job"
                placeholder="Researches options and writes briefs"
                value={job}
                onChangeText={setJob}
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground"
              />
            </View>

            <Pressable
              accessibilityRole="button"
              onPress={() => setShowInstructions((open) => !open)}
              className="flex-row items-center justify-between rounded-xl bg-subtle px-3.5 py-2.5"
            >
              <Text className="text-xs font-t3-medium text-foreground">
                {showInstructions ? "Hide standing instructions" : "Edit standing instructions"}
              </Text>
              <SymbolView
                name={showInstructions ? "chevron.up" : "chevron.down"}
                size={13}
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>

            {showInstructions ? (
              <TextInput
                accessibilityLabel="Standing instructions"
                placeholder="Optional standing instructions prepended to every card"
                value={instructions}
                onChangeText={setInstructions}
                multiline
                textAlignVertical="top"
                className="min-h-28 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs text-foreground"
              />
            ) : null}
          </View>
        ) : null}

        {step === 2 ? (
          <View className="gap-3">
            <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
              Brain (provider & model)
            </Text>
            {providerGroups.length === 0 ? (
              <View className="rounded-2xl border border-border bg-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  Using computer default model
                </Text>
                <Text className="mt-1 text-xs text-foreground-muted">
                  {effectiveModel || "Configure a provider under Settings > Computers."}
                </Text>
              </View>
            ) : (
              providerGroups.map((group) => (
                <View key={group.providerKey} className="gap-2">
                  <Text className="text-xs font-t3-bold text-foreground-muted">
                    {group.providerLabel}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    {group.models.slice(0, 12).map((option) => {
                      const picked =
                        resolvedSelection?.instanceId === option.selection.instanceId &&
                        resolvedSelection?.model === option.selection.model;
                      return (
                        <Pressable
                          key={option.key}
                          accessibilityRole="button"
                          accessibilityState={{ selected: picked }}
                          onPress={() => {
                            void Haptics.selectionAsync();
                            setModelSelection(option.selection);
                          }}
                          className={cn(
                            "min-h-10 flex-row items-center gap-1.5 rounded-full border px-3.5 py-2",
                            picked ? "border-primary bg-primary" : "border-border bg-card",
                          )}
                        >
                          <Text
                            className={cn(
                              "text-xs font-t3-medium",
                              picked ? "text-primary-foreground" : "text-foreground",
                            )}
                            numberOfLines={1}
                          >
                            {option.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ))
            )}
          </View>
        ) : null}

        {step === 3 ? (
          <View className="gap-4">
            <View className="gap-2">
              <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                How much should {name.trim() || "this bot"} ask?
              </Text>
              {MODES.map((candidate) => (
                <Pressable
                  key={candidate}
                  accessibilityRole="button"
                  accessibilityState={{ selected: mode === candidate }}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setMode(candidate);
                  }}
                  className={cn(
                    "rounded-2xl border p-3.5",
                    mode === candidate ? "border-primary bg-subtle" : "border-border bg-card",
                  )}
                >
                  <Text className="text-sm font-t3-bold text-foreground">
                    {BOARD_PERMISSION_MODE_LABELS[candidate]}
                  </Text>
                  <Text className="mt-0.5 text-xs text-foreground-muted">
                    {BOARD_PERMISSION_MODE_DESCRIPTIONS[candidate]}
                  </Text>
                </Pressable>
              ))}
            </View>

            <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-card p-3.5">
              <View className="min-w-0 flex-1">
                <Text className="text-sm font-t3-medium text-foreground">
                  Auto-pickup unassigned cards
                </Text>
                <Text className="mt-0.5 text-xs text-foreground-muted">
                  When idle, claim unassigned Today cards in its projects.
                </Text>
              </View>
              <Switch value={autoPickup} onValueChange={setAutoPickup} />
            </View>

            {props.projects.length > 0 ? (
              <View className="gap-2">
                <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                  Projects ({selectedProjectIds.length}/{props.projects.length})
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {props.projects.map((project) => {
                    const active = selectedProjectIds.includes(project.id);
                    return (
                      <Pressable
                        key={project.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => toggleProject(project.id)}
                        className={cn(
                          "min-h-10 items-center justify-center rounded-full px-3.5 py-2",
                          active ? "bg-primary" : "bg-subtle",
                        )}
                      >
                        <Text
                          className={cn(
                            "text-xs font-t3-medium",
                            active ? "text-primary-foreground" : "text-foreground",
                          )}
                        >
                          {project.title}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {step > 0 || editing ? (
          <View className="mt-1 flex-row items-center justify-between gap-3 pt-2">
            <Pressable
              accessibilityRole="button"
              disabled={step === 0 || saving}
              onPress={() => setStep((current) => Math.max(0, current - 1))}
              className="min-h-11 items-center justify-center rounded-full bg-subtle px-5 py-2.5 active:opacity-75 disabled:opacity-40"
            >
              <Text className="text-sm font-t3-medium text-foreground">Back</Text>
            </Pressable>

            {step < 3 ? (
              <Pressable
                accessibilityRole="button"
                disabled={!canAdvance || step === 0}
                onPress={() => setStep((current) => Math.min(3, current + 1))}
                className="min-h-11 flex-1 items-center justify-center rounded-full bg-primary px-5 py-2.5 active:opacity-75 disabled:opacity-40"
              >
                <Text className="text-sm font-t3-bold text-primary-foreground">Next</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                disabled={saving || !name.trim() || !job.trim() || !effectiveModel.trim()}
                onPress={() => void handleSubmit()}
                className="min-h-11 flex-1 items-center justify-center rounded-full bg-primary px-5 py-2.5 active:opacity-75 disabled:opacity-40"
              >
                <Text className="text-sm font-t3-bold text-primary-foreground">
                  {saving ? "Saving…" : editing ? "Save bot" : `Hire ${name.trim() || "bot"}`}
                </Text>
              </Pressable>
            )}
          </View>
        ) : null}
      </ScrollView>
    </AppSheet>
  );
}
