import type { Agent, AgentId, EnvironmentId, ThreadId } from "@alstead/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Linking from "expo-linking";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Switch,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AndroidSheetHeader } from "../../components/AndroidScreenHeader";
import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { AgentFace } from "../board/AgentFace";
import { STATUS_LIGHT_COLORS } from "../board/boardLogic";
import { startAndroidQuickDictation } from "./ambientBridge";
import { buildAmbientSyncPayload } from "./ambientState";
import { useAmbientDispatch } from "./useAmbientDispatch";

type QuickVoiceRouteParams = {
  readonly environmentId?: string;
  readonly projectId?: string;
  readonly projectTitle?: string;
  readonly threadId?: string;
  readonly autoListen?: string;
  readonly source?: string;
};

function parseQuickVoiceLinkUrl(url: string): QuickVoiceRouteParams | null {
  try {
    const parsed = Linking.parse(url);
    const hostOrPath = `${parsed.hostname ?? ""}/${parsed.path ?? ""}`.replace(/^\/+|\/+$/g, "");
    if (hostOrPath !== "quick-voice") return null;
    const qp = parsed.queryParams ?? {};
    const readStr = (key: string): string | undefined => {
      const value = qp[key];
      if (typeof value === "string" && value.length > 0) return value;
      if (Array.isArray(value) && typeof value[0] === "string" && value[0].length > 0) {
        return value[0];
      }
      return undefined;
    };
    return {
      environmentId: readStr("environmentId"),
      projectId: readStr("projectId"),
      projectTitle: readStr("projectTitle"),
      threadId: readStr("threadId"),
      autoListen: readStr("autoListen"),
      source: readStr("source"),
    };
  } catch {
    return null;
  }
}

/**
 * Lightweight instant voice-to-agent sheet launched from the Android home
 * screen "Talk to Alstead" widget. Auto-starts Android speech recognition,
 * shows a fast preview with optional auto-send, and lets the user re-target
 * any connected project or hired Board agent in one tap.
 */
export function QuickVoiceRouteScreen(props: StaticScreenProps<QuickVoiceRouteParams | undefined>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const routeParams = props.route.params;
  const [liveLinkEvent, setLiveLinkEvent] = useState<{
    readonly params: QuickVoiceRouteParams;
    readonly nonce: number;
  } | null>(null);

  // Catch repeat taps of the identical widget deep link while this sheet is
  // already mounted so tapping Speak on the widget always re-opens dictation.
  useEffect(() => {
    const sub = Linking.addEventListener("url", ({ url }) => {
      const parsed = parseQuickVoiceLinkUrl(url);
      if (!parsed) return;
      setLiveLinkEvent((prev) => ({
        params: parsed,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    });
    return () => sub.remove();
  }, []);

  const params = liveLinkEvent?.params ?? routeParams;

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

  const targetEnvId = params?.environmentId;
  const targetProjectId = params?.projectId;
  const targetProjectTitle = params?.projectTitle?.trim() || null;
  const targetThreadId = params?.threadId;
  const autoListen = params?.autoListen === "1";

  const hasExplicitTarget = Boolean(targetEnvId && targetProjectId);
  const paramTargetKey = hasExplicitTarget ? `${targetEnvId}::${targetProjectId}` : null;

  const exactTargetProject = useMemo(() => {
    if (!targetEnvId || !targetProjectId) return null;
    return (
      ambient.projects.find(
        (item) => item.environmentId === targetEnvId && item.projectId === targetProjectId,
      ) ?? null
    );
  }, [ambient.projects, targetEnvId, targetProjectId]);

  const [manualSelection, setManualSelection] = useState<{
    readonly targetKey: string | null;
    readonly projectKey: string;
  } | null>(null);
  const [agentSelection, setAgentSelection] = useState<{
    readonly projectKey: string | null;
    readonly agentId: AgentId | null;
  }>({ projectKey: null, agentId: null });

  const selectedProject = useMemo(() => {
    if (manualSelection && manualSelection.targetKey === paramTargetKey) {
      const manualMatch = ambient.projects.find((item) => item.key === manualSelection.projectKey);
      if (manualMatch) return manualMatch;
    }
    if (exactTargetProject) return exactTargetProject;
    if (hasExplicitTarget) return null;
    return ambient.projects[0] ?? null;
  }, [ambient.projects, exactTargetProject, hasExplicitTarget, manualSelection, paramTargetKey]);

  const selectedAgentId =
    agentSelection.projectKey === (selectedProject?.key ?? null) ? agentSelection.agentId : null;

  const displayProjectTitle = selectedProject?.projectTitle ?? targetProjectTitle;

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
  const lastTriggeredKeyRef = useRef<string | null>(null);

  const effectiveTarget = selectedProject ?? ambient.projects[0] ?? null;

  const handleSend = useCallback(
    async (overrideText?: string) => {
      if (!effectiveTarget) return;
      const text = (overrideText ?? transcript).trim();
      if (!text) return;

      setSending(true);
      setErrorMessage(null);
      setStatusMessage(null);
      try {
        const result = await dispatchPrompt({
          environmentId: effectiveTarget.environmentId,
          projectId: effectiveTarget.projectId,
          threadId:
            targetThreadId && targetProjectId === effectiveTarget.projectId
              ? (targetThreadId as ThreadId)
              : effectiveTarget.activeThreadId,
          agentId: selectedAgentId,
          text,
        });
        if (result.ok) {
          setTranscript("");
          setStatusMessage(
            selectedAgentId
              ? `Filed card for agent in ${effectiveTarget.projectTitle}.`
              : `Sent to ${result.threadTitle || effectiveTarget.projectTitle}.`,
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
    [dispatchPrompt, effectiveTarget, selectedAgentId, targetProjectId, targetThreadId, transcript],
  );

  const triggerDictation = useCallback(async () => {
    if (listening) return;
    setListening(true);
    setErrorMessage(null);
    try {
      const promptLabel = displayProjectTitle
        ? `Speak to ${displayProjectTitle}`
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
  }, [autoSend, displayProjectTitle, handleSend, listening]);

  const listenRequestKey = `${paramTargetKey ?? "default"}:${liveLinkEvent?.nonce ?? 0}`;

  useEffect(() => {
    if (
      autoListen &&
      listenRequestKey !== lastTriggeredKeyRef.current &&
      (selectedProject !== null || targetProjectTitle !== null)
    ) {
      // Short frame delay so the Android formSheet finishes attaching before
      // launching the system speech recognizer activity on top of it. Only mark
      // the request key consumed once the timer actually fires so hydration
      // re-renders can never cancel auto-listen before it starts.
      const timer = setTimeout(() => {
        if (lastTriggeredKeyRef.current === listenRequestKey) return;
        lastTriggeredKeyRef.current = listenRequestKey;
        void triggerDictation();
      }, 180);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [autoListen, listenRequestKey, selectedProject, targetProjectTitle, triggerDictation]);

  return (
    <View
      collapsable={false}
      className="bg-sheet ios:flex-1"
      style={Platform.OS === "android" ? { maxHeight: windowHeight * 0.9 } : undefined}
    >
      {Platform.OS === "android" ? (
        <AndroidSheetHeader
          title={displayProjectTitle ? `Talk to ${displayProjectTitle}` : "Talk to Alstead"}
          onBack={() => navigation.goBack()}
          hideBottomBorder
        />
      ) : null}
      <ScrollView
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        className="android:shrink android:grow-0 ios:flex-1"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: Platform.OS === "android" ? 6 : Math.max(insets.top, 16) + 8,
          paddingBottom: 16,
          gap: 14,
        }}
      >
        {Platform.OS !== "android" ? (
          <View className="flex-row items-center justify-between">
            <View className="flex-1">
              <Text className="text-xl font-t3-bold text-foreground">
                {displayProjectTitle ? `Talk to ${displayProjectTitle}` : "Talk to Alstead"}
              </Text>
              <Text className="mt-0.5 text-xs text-foreground-muted">
                {effectiveTarget
                  ? `${effectiveTarget.projectTitle} · ${effectiveTarget.statusWord} (${effectiveTarget.computerLabel})`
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
        ) : (
          <View className="flex-row items-center gap-2">
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: effectiveTarget
                  ? STATUS_LIGHT_COLORS[effectiveTarget.statusTone]
                  : STATUS_LIGHT_COLORS.idle,
              }}
            />
            <Text className="flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {effectiveTarget
                ? `${effectiveTarget.statusWord} · ${effectiveTarget.computerLabel}`
                : params?.projectTitle
                  ? `Connecting to ${params.projectTitle}…`
                  : "Connect a computer to speak to a project"}
            </Text>
          </View>
        )}

        {ambient.projects.length === 0 && !params?.projectTitle ? (
          <EmptyState
            title="No connected projects"
            detail="Connect to your computer in Settings > Computers first, then tap your home screen widget to talk directly to any project."
            variant="plain"
          />
        ) : (
          <>
            {/* Project switcher */}
            {ambient.projects.length > 0 ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">Project</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 8 }}
                >
                  {ambient.projects.map((item) => {
                    const active = effectiveTarget?.key === item.key;
                    return (
                      <Pressable
                        key={item.key}
                        accessibilityRole="button"
                        onPress={() => {
                          setManualSelection({
                            targetKey: paramTargetKey,
                            projectKey: item.key,
                          });
                          setAgentSelection({ projectKey: item.key, agentId: null });
                        }}
                        className={cn(
                          "flex-row items-center gap-1.5 rounded-full px-3.5 py-2",
                          active ? "bg-primary" : "bg-subtle",
                        )}
                      >
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 3.5,
                            backgroundColor: STATUS_LIGHT_COLORS[item.statusTone],
                          }}
                        />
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
            ) : null}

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
                    onPress={() =>
                      setAgentSelection({
                        projectKey: selectedProject?.key ?? null,
                        agentId: null,
                      })
                    }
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
                        onPress={() =>
                          setAgentSelection({
                            projectKey: selectedProject?.key ?? null,
                            agentId: agent.id,
                          })
                        }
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
              className="min-h-24 rounded-2xl border border-border bg-card p-3.5 text-base text-foreground"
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
          </>
        )}
      </ScrollView>

      {ambient.projects.length > 0 || params?.projectTitle ? (
        <View
          className="gap-2.5 px-5 pt-2"
          style={{ paddingBottom: Math.max(insets.bottom, 20) + 18 }}
        >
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
              disabled={sending || !effectiveTarget || transcript.trim().length === 0}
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
        </View>
      ) : null}
    </View>
  );
}
