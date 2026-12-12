import { useMemo } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { EmptyState } from "../../components/EmptyState";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import { useAndroidControlSizing } from "../../components/useAndroidControlSizing";
import { BoardScreen } from "../board/BoardScreen";
import { BoardDetailPane } from "../board/BoardDetailPane";
import { HomeRouteScreen } from "../home/HomeRouteScreen";
import { InboxScreen } from "../inbox/InboxScreen";
import { MaterialInboxToolbar } from "../inbox/MaterialInboxToolbar.android";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen";
import { MaterialPullRequestToolbar } from "../pull-requests/MaterialPullRequestToolbar.android";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { AndroidWorkspaceNavigation } from "./AndroidWorkspaceNavigation";
import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";
import { WORKSPACE_TAB_TITLES } from "./workspace-tabs-state";

export function WorkspaceRootScreen() {
  const { layout } = useAdaptiveWorkspaceLayout();
  const workspace = useWorkspaceTabs()!;
  const insets = useSafeAreaInsets();
  const { fabClearance } = useAndroidControlSizing();
  const context = useMemo(
    () => ({
      ...workspace,
      bottomClearance: workspace.state.selectedTab === "threads" ? fabClearance + 16 : 16,
    }),
    [workspace, fabClearance],
  );

  // Split lists live beside the navigator; Home remains an empty detail pane.
  if (layout.usesSplitView) {
    return workspace.state.selectedTab === "threads" ? (
      <HomeRouteScreen />
    ) : workspace.state.selectedTab === "board" ? (
      <>
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <AndroidScreenHeader title={WORKSPACE_TAB_TITLES[workspace.state.selectedTab]} />
        <BoardDetailPane />
      </>
    ) : (
      <>
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <AndroidScreenHeader title={WORKSPACE_TAB_TITLES[workspace.state.selectedTab]} />
        <View className="flex-1 items-center justify-center px-10">
          {workspace.state.selectedTab === "inbox" ? (
            <EmptyState
              title="Select an item"
              detail="Choose something from the Inbox to open it."
              variant="plain"
            />
          ) : (
            <EmptyState
              title="Select a pull request"
              detail="Choose a pull request from the sidebar to review it."
              variant="plain"
            />
          )}
        </View>
      </>
    );
  }

  return (
    <WorkspaceTabsContext value={context}>
      <View className="flex-1 bg-header">
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <SafeAreaInsetsContext value={{ ...insets, bottom: 0 }}>
          <View className="flex-1">
            {workspace.state.selectedTab === "threads" ? (
              <HomeRouteScreen />
            ) : workspace.state.selectedTab === "inbox" ? (
              <>
                <MaterialInboxToolbar />
                <MaterialScreenContent>
                  <InboxScreen />
                </MaterialScreenContent>
              </>
            ) : workspace.state.selectedTab === "board" ? (
              <>
                <AndroidScreenHeader title="Board" />
                <MaterialScreenContent>
                  <BoardScreen />
                </MaterialScreenContent>
              </>
            ) : (
              <>
                <MaterialPullRequestToolbar />
                <MaterialScreenContent>
                  <PullRequestsScreen />
                </MaterialScreenContent>
              </>
            )}
          </View>
        </SafeAreaInsetsContext>
        <AndroidWorkspaceNavigation />
      </View>
    </WorkspaceTabsContext>
  );
}
