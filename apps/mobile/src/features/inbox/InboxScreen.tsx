import { LegendList } from "@legendapp/list/react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { memo, use, useCallback, useMemo } from "react";
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  View,
  type ScrollViewProps,
} from "react-native";
import { ScrollViewMarker } from "react-native-screens";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useProjects } from "../../state/entities";
import { useWorkspaceState } from "../../state/workspace";
import { useHomeThreadSelection } from "../home/home-thread-navigation";
import {
  scopedPullRequestListKey,
  type EnvironmentPullRequestListEntry,
} from "../pull-requests/pullRequestList";
import {
  selectedThreadRowColors,
  THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE,
  THREAD_LIST_V2_SIDEBAR_ROW_STYLE,
} from "../threads/thread-list-v2-row-appearance";
import { useAndroidWorkspaceSelection } from "../workspace/useAndroidWorkspaceSelection";
import { useWorkspaceTabs } from "../workspace/WorkspaceTabsContext";
import { INBOX_REASON_LABEL, type InboxItem, type InboxReason } from "./inboxItems";
import { useInbox } from "./useInbox";

// Hues match the thread list's status labels and the pull request review glyphs.
const REASON_APPEARANCE: Readonly<
  Record<
    InboxReason,
    { readonly icon: AppSymbolName; readonly tone: "warning" | "info" | "danger" }
  >
> = {
  approval: { icon: "exclamationmark.shield", tone: "warning" },
  question: { icon: "questionmark.bubble", tone: "info" },
  failed: { icon: "exclamationmark.circle", tone: "danger" },
  limited: { icon: "exclamationmark.circle", tone: "warning" },
  "review-requested": { icon: "person.badge.clock", tone: "warning" },
  "changes-requested": { icon: "person.fill.xmark", tone: "danger" },
  "checks-failing": { icon: "xmark.circle.fill", tone: "danger" },
};
const TONE_CLASS = {
  warning: { text: "text-warning-foreground", tint: "accent-warning-foreground" },
  info: { text: "text-adaptive-indigo-600-300", tint: "accent-adaptive-indigo-600-300" },
  danger: { text: "text-danger-foreground", tint: "accent-danger-foreground" },
} as const;

function InboxScrollView(props: ScrollViewProps) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollViewMarker>
      <ScrollView
        {...props}
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        contentOffset={props.contentOffset ?? { x: 0, y: -insets.top }}
      />
    </ScrollViewMarker>
  );
}

const InboxRow = memo(function InboxRow(props: {
  readonly item: InboxItem;
  readonly context: string;
  readonly selected: boolean;
  readonly sidebar: boolean;
  readonly onSelect: (item: InboxItem) => void;
}) {
  const { item, selected, sidebar } = props;
  const reason = INBOX_REASON_LABEL[item.reason];
  const appearance = REASON_APPEARANCE[item.reason];
  const tone = TONE_CLASS[appearance.tone];
  const title = item.kind === "thread" ? item.thread.title : item.pullRequest.title;
  // The agent's latest reply, one line, so the row says what happened.
  const preview = item.kind === "thread" ? (item.thread.latestVisibleMessage?.text ?? null) : null;
  const foreground = selected
    ? selectedThreadRowColors.foregroundClassName
    : sidebar
      ? "text-drawer-foreground"
      : "text-foreground";
  const muted = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : sidebar
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted";
  return (
    <View style={sidebar ? THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE : undefined}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${reason}, ${item.kind === "thread" ? "thread" : "pull request"} ${title}, ${props.context}`}
        onPress={() => props.onSelect(item)}
        style={sidebar ? THREAD_LIST_V2_SIDEBAR_ROW_STYLE : undefined}
        className={cn(
          "flex-row gap-3 overflow-hidden",
          !sidebar && "px-4 active:bg-row-hover",
          sidebar && "bg-drawer",
          sidebar && !selected && "active:bg-thread-hover",
          selected && "bg-thread-selected",
        )}
      >
        <View className={sidebar ? "pt-0.5" : "pt-2.5"}>
          <SymbolView
            name={appearance.icon}
            size={20}
            tintColorClassName={selected ? selectedThreadRowColors.iconTintClassName : tone.tint}
          />
        </View>
        <View
          className={cn("min-w-0 flex-1 gap-1", !sidebar && "border-b border-border-subtle py-2.5")}
        >
          <View className="flex-row items-center gap-2">
            <Text
              className={cn(
                "min-w-0 flex-1 text-xs font-t3-medium",
                selected ? selectedThreadRowColors.foregroundClassName : tone.text,
              )}
              numberOfLines={1}
            >
              {reason}
            </Text>
            <Text className={cn("text-2xs tabular-nums", muted)}>{relativeTime(item.at)}</Text>
          </View>
          <Text
            className={cn("text-base leading-5 font-t3-medium", foreground)}
            numberOfLines={2}
            ellipsizeMode="tail"
          >
            {title}
          </Text>
          {preview ? (
            <Text className={cn("text-sm leading-5", muted)} numberOfLines={1}>
              {preview}
            </Text>
          ) : null}
          <Text className={cn("text-xs", muted)} numberOfLines={1}>
            {props.context}
          </Text>
        </View>
      </Pressable>
    </View>
  );
});

/** Everything waiting on the owner; each row says why and opens the thread or pull request. */
export function InboxScreen(
  props: {
    readonly sidebar?: boolean;
    readonly selectedThreadKey?: string | null;
    readonly selectedPullRequestKey?: string | null;
  } = {},
) {
  const navigation = useNavigation();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabs();
  const insets = useSafeAreaInsets();
  const items = useInbox();
  const projects = useProjects();
  const { environments } = useWorkspaceState();
  const sidebar = props.sidebar === true || primaryColumn !== null;
  const selectedThreadKey = props.selectedThreadKey ?? primaryColumn?.selectedThreadKey ?? null;
  const selectedPullRequestKey =
    props.selectedPullRequestKey ?? primaryColumn?.selectedPullRequestKey ?? null;
  const selectThread = useHomeThreadSelection();
  const selectAndroidWorkspace = useAndroidWorkspaceSelection();
  const selectPullRequest = useCallback(
    (item: EnvironmentPullRequestListEntry) => {
      const params = {
        environmentId: String(item.environmentId),
        projectId: String(item.projectId),
        repository: item.repository,
        number: item.number,
        host: item.host,
        initialSummary: item,
      };
      if (Platform.OS === "android") selectAndroidWorkspace({ name: "PullRequest", params });
      else navigation.navigate("PullRequest", params);
    },
    [navigation, selectAndroidWorkspace],
  );
  const onSelect = useCallback(
    (item: InboxItem) => {
      Keyboard.dismiss();
      if (item.kind === "thread") selectThread(item.thread);
      else selectPullRequest(item.pullRequest);
    },
    [selectThread, selectPullRequest],
  );
  // Rows carry what they draw, so a project title arriving or a selection moving re-renders them.
  const rows = useMemo(() => {
    const projectTitles = new Map(
      projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
    );
    const environmentLabels = new Map(
      environments.map((environment) => [environment.environmentId, environment.environmentLabel]),
    );
    // Name the environment only when there is more than one to tell apart.
    const withEnvironment = (text: string | undefined, environmentId: EnvironmentId) =>
      [text, environments.length > 1 ? environmentLabels.get(environmentId) : undefined]
        .filter(Boolean)
        .join(" · ");
    return items.map((item) =>
      item.kind === "thread"
        ? {
            item,
            context: withEnvironment(
              projectTitles.get(`${item.thread.environmentId}:${item.thread.projectId}`),
              item.thread.environmentId,
            ),
            selected:
              scopedThreadKey(item.thread.environmentId, item.thread.id) === selectedThreadKey,
          }
        : {
            item,
            context: withEnvironment(
              `${item.pullRequest.repository} #${item.pullRequest.number}`,
              item.pullRequest.environmentId,
            ),
            selected: scopedPullRequestListKey(item.pullRequest) === selectedPullRequestKey,
          },
    );
  }, [items, projects, environments, selectedThreadKey, selectedPullRequestKey]);
  const renderItem = useCallback(
    ({ item: row }: { readonly item: (typeof rows)[number] }) => (
      <InboxRow
        item={row.item}
        context={row.context}
        selected={row.selected}
        sidebar={sidebar}
        onSelect={onSelect}
      />
    ),
    [sidebar, onSelect],
  );

  return (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        data={rows}
        keyExtractor={(row) => row.item.key}
        // One-line titles measure about 78pt, two-line titles about 98pt.
        estimatedItemSize={88}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? InboxScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: insets.top } : undefined}
        contentInsetStartAdjustment={Platform.OS === "ios" ? insets.top : 0}
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, workspace?.bottomClearance ?? 0),
        }}
        alwaysBounceVertical
        renderItem={renderItem}
        ListEmptyComponent={
          <View className="px-8 py-12">
            <EmptyState
              title="Nothing needs you right now."
              detail="Approvals, questions, failed runs, and pull requests waiting on you show up here."
              variant="plain"
            />
          </View>
        }
      />
    </View>
  );
}
