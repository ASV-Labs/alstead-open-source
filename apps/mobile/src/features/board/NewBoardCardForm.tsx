import type { Agent, AgentId, AgentPermissionMode, ProjectId } from "@alstead/contracts";
import type { EnvironmentProject } from "@alstead/client-runtime/state/shell";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { AgentFace } from "./AgentFace";
import { BOARD_PERMISSION_MODE_LABELS } from "./boardLogic";

const PERMISSION_MODES: ReadonlyArray<AgentPermissionMode> = [
  "approval-required",
  "auto",
  "full-access",
];

export function NewBoardCardForm(props: {
  readonly agents: ReadonlyArray<Agent>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly initialAgentId?: AgentId | null;
  readonly initialProjectId?: ProjectId | null;
  readonly onSubmit: (card: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly doneWhen: string;
    readonly notes?: string;
    readonly agentId: AgentId | null;
    readonly permissionMode: AgentPermissionMode;
  }) => Promise<boolean>;
  readonly onCancel?: () => void;
}) {
  const [title, setTitle] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [notes, setNotes] = useState("");
  const [agentId, setAgentId] = useState<AgentId | null>(props.initialAgentId ?? null);
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>("approval-required");
  const [projectId, setProjectId] = useState<ProjectId | null>(
    props.initialProjectId ?? props.projects[0]?.id ?? null,
  );
  const [busy, setBusy] = useState(false);

  const effectiveProjectId = projectId ?? props.projects[0]?.id ?? null;
  const ready =
    effectiveProjectId !== null && title.trim().length > 0 && doneWhen.trim().length > 0 && !busy;

  const submit = async () => {
    if (!ready || !effectiveProjectId) return;
    setBusy(true);
    try {
      const ok = await props.onSubmit({
        projectId: effectiveProjectId,
        title: title.trim(),
        doneWhen: doneWhen.trim(),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        agentId,
        permissionMode,
      });
      if (ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setTitle("");
        setDoneWhen("");
        setNotes("");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="text-sm font-t3-bold text-foreground">File a card</Text>
        {props.onCancel ? (
          <Pressable
            accessibilityRole="button"
            onPress={props.onCancel}
            className="min-h-8 items-center justify-center rounded-full bg-subtle px-3 py-1"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">Cancel</Text>
          </Pressable>
        ) : null}
      </View>

      <TextInput
        accessibilityLabel="Card title"
        placeholder="What needs to get done?"
        value={title}
        onChangeText={setTitle}
        className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
      />
      <TextInput
        accessibilityLabel="Done when"
        placeholder="Done when… (how you know it's finished)"
        value={doneWhen}
        onChangeText={setDoneWhen}
        className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
      />
      <TextInput
        accessibilityLabel="Card notes"
        placeholder="Optional notes or links"
        value={notes}
        onChangeText={setNotes}
        multiline
        textAlignVertical="top"
        className="min-h-16 rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
      />

      {props.agents.length > 0 ? (
        <View className="gap-1.5">
          <Text className="text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Assign to bot
          </Text>
          <View className="flex-row flex-wrap gap-1.5">
            <Pressable
              accessibilityRole="button"
              onPress={() => setAgentId(null)}
              className={cn(
                "min-h-9 items-center justify-center rounded-full px-3 py-1.5",
                agentId === null ? "bg-primary" : "bg-subtle",
              )}
            >
              <Text
                className={cn(
                  "text-2xs font-t3-medium",
                  agentId === null ? "text-primary-foreground" : "text-foreground",
                )}
              >
                Unassigned
              </Text>
            </Pressable>
            {props.agents.map((agent) => {
              const picked = agentId === agent.id;
              return (
                <Pressable
                  key={agent.id}
                  accessibilityRole="button"
                  onPress={() => setAgentId(agent.id)}
                  className={cn(
                    "min-h-9 flex-row items-center gap-1.5 rounded-full px-3 py-1.5",
                    picked ? "bg-primary" : "bg-subtle",
                  )}
                >
                  <AgentFace face={agent.face} size={16} />
                  <Text
                    className={cn(
                      "text-2xs font-t3-medium",
                      picked ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {agent.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-1.5">
        {PERMISSION_MODES.map((mode) => (
          <Pressable
            key={mode}
            accessibilityRole="button"
            onPress={() => setPermissionMode(mode)}
            className={cn(
              "min-h-8 items-center justify-center rounded-full px-3 py-1",
              permissionMode === mode ? "bg-primary" : "bg-subtle",
            )}
          >
            <Text
              className={cn(
                "text-2xs font-t3-medium",
                permissionMode === mode ? "text-primary-foreground" : "text-foreground",
              )}
            >
              {BOARD_PERMISSION_MODE_LABELS[mode]}
            </Text>
          </Pressable>
        ))}
      </View>

      {props.projects.length > 1 ? (
        <View className="gap-1.5">
          <Text className="text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Project ({props.projects.length})
          </Text>
          <View className="overflow-hidden rounded-xl border border-border bg-screen">
            <ScrollView
              nestedScrollEnabled
              style={{ maxHeight: 176 }}
              contentContainerStyle={{ padding: 6, gap: 4 }}
            >
              {props.projects.map((project) => {
                const picked = effectiveProjectId === project.id;
                return (
                  <Pressable
                    key={project.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: picked }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setProjectId(project.id);
                    }}
                    className={cn(
                      "min-h-10 flex-row items-center justify-between gap-2 rounded-lg px-3 py-2 active:opacity-80",
                      picked ? "bg-primary" : "bg-transparent",
                    )}
                  >
                    <Text
                      className={cn(
                        "flex-1 text-xs font-t3-medium",
                        picked ? "text-primary-foreground" : "text-foreground",
                      )}
                      numberOfLines={1}
                    >
                      {project.title}
                    </Text>
                    {picked ? (
                      <SymbolView
                        name="checkmark"
                        size={13}
                        tintColorClassName="accent-primary-foreground"
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        disabled={!ready}
        onPress={() => void submit()}
        className="min-h-11 items-center justify-center rounded-full bg-primary py-2.5 active:opacity-75 disabled:opacity-40"
      >
        <Text className="text-sm font-t3-bold text-primary-foreground">
          {busy ? "Filing…" : "Hand off card"}
        </Text>
      </Pressable>
    </View>
  );
}
