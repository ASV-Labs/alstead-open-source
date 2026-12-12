import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import { BoardScreen } from "../board/BoardScreen";
import { InboxScreen } from "../inbox/InboxScreen";
import { MaterialInboxToolbar } from "../inbox/MaterialInboxToolbar.android";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen";
import { MaterialPullRequestToolbar } from "../pull-requests/MaterialPullRequestToolbar.android";
import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";

export function AndroidWorkspaceSidebar(props: {
  readonly children: ReactNode;
  readonly onRequestVisibility: () => void;
  readonly selectedPullRequestKey: string | null;
  readonly selectedThreadKey: string | null;
}) {
  const workspace = useWorkspaceTabs()!;
  const context = useMemo(() => ({ ...workspace, bottomClearance: 16 }), [workspace]);
  return workspace.state.selectedTab === "threads" ? (
    props.children
  ) : (
    <WorkspaceTabsContext value={context}>
      <View className="flex-1 bg-header">
        {workspace.state.selectedTab === "inbox" ? (
          <>
            <MaterialInboxToolbar />
            <MaterialScreenContent insetHorizontal>
              <InboxScreen
                sidebar
                selectedThreadKey={props.selectedThreadKey}
                selectedPullRequestKey={props.selectedPullRequestKey}
              />
            </MaterialScreenContent>
          </>
        ) : workspace.state.selectedTab === "board" ? (
          <>
            <AndroidScreenHeader title="Board" />
            <MaterialScreenContent insetHorizontal>
              <BoardScreen sidebar />
            </MaterialScreenContent>
          </>
        ) : (
          <>
            <MaterialPullRequestToolbar onRequestVisibility={props.onRequestVisibility} />
            <MaterialScreenContent insetHorizontal>
              <PullRequestsScreen sidebar selectedPullRequestKey={props.selectedPullRequestKey} />
            </MaterialScreenContent>
          </>
        )}
      </View>
    </WorkspaceTabsContext>
  );
}
