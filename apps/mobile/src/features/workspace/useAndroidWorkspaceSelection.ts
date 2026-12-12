import { CommonActions, useNavigation } from "@react-navigation/native";
import { useCallback } from "react";
import { Keyboard } from "react-native";
import {
  androidWorkspaceNavigationState,
  type AndroidWorkspaceDestination,
} from "../../lib/android-workspace-navigation";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";

export function useAndroidWorkspaceSelection() {
  const navigation = useNavigation();
  const workspace = useWorkspaceTabs();
  const dispatch = workspace?.dispatch;
  const isTabActive = workspace?.isTabActive;
  return useCallback(
    (
      destination: AndroidWorkspaceDestination,
      reviewers?: ReactNavigation.RootParamList["PullRequestReviewers"],
    ) => {
      Keyboard.dismiss();
      // Inbox rows open both kinds of detail; Back returns to the Inbox.
      if (!isTabActive?.("inbox"))
        dispatch?.({
          type: "select",
          tab: destination.name === "Thread" ? "threads" : "pullRequests",
        });
      navigation.dispatch((state) =>
        CommonActions.reset(androidWorkspaceNavigationState(state, destination, reviewers)),
      );
    },
    [navigation, dispatch, isTabActive],
  );
}
