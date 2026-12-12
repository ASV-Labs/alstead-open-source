import type { Agent, AgentId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Switch, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { AgentFace } from "../board/AgentFace";
import { startAndroidQuickDictation } from "./ambientBridge";
import { buildAmbientSyncPayload } from "./ambientState";
import { useAmbientDispatch } from "./useAmbientDispatch";

type QuickVoiceRouteParams = {
  readonly environmentId?: string;
  readonly projectId?: string;
  readonly threadId?: string;
  readonly autoListen?: string;
  readonly source?: string;
};

/**
 * Lightweight instant voice-to-agent sheet launched from the Android home
 * screen "Talk to Alstead" widget. Auto-starts Android speech recognition,
 * shows a fast preview with optional auto-send, and lets the user re-target
 * any connected project or hired Board agent in one tap.
 */
export function QuickVoiceRouteScreen(props: StaticScreenProps<QuickVoiceRouteParams | undefined>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const params = props.route.params;

  const projects = useProjects();
  const threads = useThreadShells();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const dispatchPrompt = useAmbientDispatch();

  const ambient = useMemo(
    () =>
      buildAmbientSyncPayload({
        projects,
        threads,
        environments: connectedEnvironments,
      }),
    [projects, threads, connectedEnvironments],
  );

  const initialProjectKey = useMemo(() => {
    if (params?.environmentId && params?.projectId) {
      const exact = ambient.projects.find(
        (item) =>
          item.environmentId === params.environmentId && item.projectId === params.projectId,
      );
      if (exact) return exact.key;
    }
    return ambient.projects[0]?.key ?? null;
  }, [ambient.projects, params?.environmentId, params?.projectId]);

  const paramTargetKey =
    params?.environmentId && params?.projectId
      ? `${params.environmentId}::${params.projectId}`
      : null;
  const lastAppliedParamTargetRef = useRef<string | null>(paramTargetKey);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(initialProjectKey);
  const [selectedAgentId, setSelectedAgentId] = useState<AgentId | null>(null);
  const autoTriggeredRef = useRef(false);

  useEffect(() => {
    if (paramTargetKey && paramTargetKey !== lastAppliedParamTargetRef.current) {
      lastAppliedParamTargetRef.current = paramTargetKey;
      setSelectedProjectKey(initialProjectKey);
      setSelectedAgentId(null);
      autoTriggeredRef.current = false;
      return;
    }
    if (!selectedProjectKey && initialProjectKey) {
      setSelectedProjectKey(initialProjectKey);
    }
  }, [initialProjectKey, paramTargetKey, selectedProjectKey]);

  const selectedProject = useMemo(
    () =>
      ambient.projects.find((item) => item.key === selectedProjectKey) ??
      ambient.projects[0] ??
      null,
    [ambient.projects, selectedProjectKey],
  );

  const boardQuery = useEnvironmentQuery(
    selectedProject
      ? serverEnvironment.agentBoardLive({
          environmentId: selectedProject.environmentId,
          input: {},
        })
      : null,
  );
  const projectAgents = useMemo<ReadonlyArray<Agent>>(() => {
    if (!selectedProject || !boardQuery.data) return [];
    return boardQuery.data.agents.filter(
      (agent) =>
        !agent.retired &&
        !agent.paused &&
        (agent.projectIds.length === 0 || agent.projectIds.includes(selectedProject.projectId)),
    );
  }, [boardQuery.data, selectedProject]);

  const [transcript, setTranscript] = useState("");
  const [autoSend, setAutoSend] = useState(false);
  const [listening, setListening] = useState(false);
  const [sending, setSending] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastThreadRef, setLastThreadRef] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null>(null);

  const handleSend = useCallback(
    async (overrideText?: string) => {
      if (!selectedProject) return;
      const text = (overrideText ?? transcript).trim();
      if (!text) return;

      setSending(true);
      setErrorMessage(null);
      setStatusMessage(null);
      try {
        const result = await dispatchPrompt({
          environmentId: selectedProject.environmentId,
          projectId: selectedProject.projectId,
          threadId:
            params?.threadId && params.projectId === selectedProject.projectId
              ? (params.threadId as ThreadId)
              : selectedProject.activeThreadId,
          agentId: selectedAgentId,
          text,
        });
        if (result.ok) {
          setTranscript("");
          setStatusMessage(
            selectedAgentId
              ? `Filed card for agent in ${selectedProject.projectTitle}.`
              : `Sent to ${result.threadTitle || selectedProject.projectTitle}.`,
          );
          if (result.threadId) {
            setLastThreadRef({
              environmentId: result.environmentId,
              threadId: result.threadId,
            });
          }
        } else {
          setErrorMessage(result.error ?? "Could not send prompt.");
        }
      } finally {
        setSending(false);
      }
    },
    [
      dispatchPrompt,
      params?.projectId,
      params?.threadId,
      selectedAgentId,
      selectedProject,
      transcript,
    ],
  );

  const triggerDictation = useCallback(async () => {
    if (listening) return;
    setListening(true);
    setErrorMessage(null);
    try {
      const promptLabel = selectedProject
        ? `Speak to ${selectedProject.projectTitle}`
        : "Speak to Alstead";
      const result = await startAndroidQuickDictation(promptLabel);
      if (!result.cancelled && result.transcript.length > 0) {
        setTranscript(result.transcript);
        if (autoSend) {
          await handleSend(result.transcript);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Voice capture failed.");
    } finally {
      setListening(false);
    }
  }, [autoSend, handleSend, listening, selectedProject]);

  useEffect(() => {
    if (params?.autoListen === "1" && !autoTriggeredRef.current && selectedProject) {
      autoTriggeredRef.current = true;
      void triggerDictation();
    }
  }, [params?.autoListen, selectedProject, triggerDictation]);

  return (
    <ScrollView
      className="flex-1 bg-sheet"
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: Math.max(insets.top, 16) + 8,
        paddingBottom: Math.max(insets.bottom, 20) + 20,
        gap: 16,
      }}
    >
      <View className="flex-row items-center justify-between">
        <View className="flex-1">
          <Text className="text-xl font-t3-bold text-foreground">Talk to Alstead</Text>
          <Text className="mt-0.5 text-xs text-foreground-muted">
            {selectedProject
              ? `${selectedProject.projectTitle} · ${selectedProject.statusWord} (${selectedProject.computerLabel})`
              : "Connect a computer to speak to a project"}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => navigation.goBack()}
          className="rounded-full bg-subtle px-3.5 py-1.5"
        >
          <Text className="text-xs font-t3-medium text-foreground">Close</Text>
        </Pressable>
      </View>

      {ambient.projects.length === 0 ? (
        <EmptyState
          title="No connected projects"
          detail="Connect to your computer in Settings > Computers first, then tap your home screen widget to talk directly to any project."
          variant="plain"
        />
      ) : (
        <>
          {/* Project switcher */}
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">Project</Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 8 }}
            >
              {ambient.projects.map((item) => {
                const active = selectedProject?.key === item.key;
                return (
                  <Pressable
                    key={item.key}
                    accessibilityRole="button"
                    onPress={() => {
                      setSelectedProjectKey(item.key);
                      setSelectedAgentId(null);
                    }}
                    className={cn("rounded-full px-3.5 py-2", active ? "bg-primary" : "bg-subtle")}
                  >
                    <Text
                      className={cn(
                        "text-xs font-t3-medium",
                        active ? "text-primary-foreground" : "text-foreground",
                      )}
                    >
                      {item.projectTitle} · {item.statusWord}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {/* Optional Board agent targeting */}
          {projectAgents.length > 0 ? (
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">Target</Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 8 }}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setSelectedAgentId(null)}
                  className={cn(
                    "rounded-full px-3 py-1.5",
                    selectedAgentId === null ? "bg-primary" : "bg-subtle",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      selectedAgentId === null ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    Latest thread
                  </Text>
                </Pressable>
                {projectAgents.map((agent) => {
                  const active = selectedAgentId === agent.id;
                  return (
                    <Pressable
                      key={agent.id}
                      accessibilityRole="button"
                      onPress={() => setSelectedAgentId(agent.id)}
                      className={cn(
                        "flex-row items-center gap-1.5 rounded-full px-3 py-1.5",
                        active ? "bg-primary" : "bg-subtle",
                      )}
                    >
                      <AgentFace face={agent.face} size={18} />
                      <Text
                        className={cn(
                          "text-xs font-t3-medium",
                          active ? "text-primary-foreground" : "text-foreground",
                        )}
                      >
                        {agent.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Transcript box */}
          <TextInput
            accessibilityLabel="Voice transcript"
            multiline
            placeholder="Tap Speak below or type a quick instruction…"
            value={transcript}
            onChangeText={setTranscript}
            className="min-h-28 rounded-2xl border border-border bg-card p-4 text-base text-foreground"
            textAlignVertical="top"
          />

          {/* Auto-send toggle */}
          <View className="flex-row items-center justify-between rounded-2xl bg-card px-4 py-3">
            <View className="flex-1 pr-3">
              <Text className="text-sm font-t3-medium text-foreground">
                Auto-send after speaking
              </Text>
              <Text className="text-xs text-foreground-muted">
                Skip preview and deliver immediately after dictation finishes
              </Text>
            </View>
            <Switch value={autoSend} onValueChange={setAutoSend} />
          </View>

          {errorMessage ? (
            <Text className="text-sm text-danger-foreground">{errorMessage}</Text>
          ) : null}
          {statusMessage ? (
            <Text className="text-sm font-t3-medium text-foreground">{statusMessage}</Text>
          ) : null}

          {/* Action buttons */}
          <View className="flex-row gap-3">
            <Pressable
              accessibilityRole="button"
              disabled={listening || sending}
              onPress={() => void triggerDictation()}
              className="flex-1 items-center rounded-full bg-subtle py-3.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-bold text-foreground">
                {listening ? "Listening…" : "Speak"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={sending || transcript.trim().length === 0}
              onPress={() => void handleSend()}
              className="flex-1 items-center rounded-full bg-primary py-3.5 active:opacity-75 disabled:opacity-40"
            >
              <Text className="text-sm font-t3-bold text-primary-foreground">
                {sending ? "Sending…" : "Send"}
              </Text>
            </Pressable>
          </View>

          {lastThreadRef ? (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                navigation.navigate("Thread", {
                  environmentId: lastThreadRef.environmentId,
                  threadId: lastThreadRef.threadId,
                })
              }
              className="items-center rounded-full border border-border py-3 active:opacity-75"
            >
              <Text className="text-sm font-t3-medium text-foreground">Open live thread</Text>
            </Pressable>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}
