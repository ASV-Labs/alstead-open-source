import {
  CommonActions,
  StackActions,
  useFocusEffect,
  useNavigation,
} from "@react-navigation/native";
import { useCallback } from "react";
import { BackHandler, Keyboard, Platform } from "react-native";
import { androidWorkspaceNavigationState } from "../../lib/android-workspace-navigation";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

/** Android: show a root list, closing any detail above Home. */
export function useSelectWorkspaceTab() {
  const navigation = useNavigation();
  const dispatch = useWorkspaceTabs()?.dispatch;
  return useCallback(
    (tab: WorkspaceTab) => {
      dispatch?.({ type: "select", tab });
      navigation.dispatch((state) => CommonActions.reset(androidWorkspaceNavigationState(state)));
    },
    [navigation, dispatch],
  );
}

/**
 * Leaves a detail for the list it came from: `tab`, or the Inbox when the detail was opened
 * there, since Inbox rows open threads and pull requests alike.
 */
export function useWorkspaceListNavigation(tab: WorkspaceTab) {
  const navigation = useNavigation();
  const isTabActive = useWorkspaceTabs()?.isTabActive;
  const selectTab = useSelectWorkspaceTab();
  return useCallback(() => {
    if (Platform.OS === "android") selectTab(isTabActive?.("inbox") ? "inbox" : tab);
    else if (navigation.canGoBack()) navigation.goBack();
    else navigation.dispatch(StackActions.replace("Home"));
  }, [navigation, selectTab, isTabActive, tab]);
}

/** Only base details own this Back handler; focused sheets and nested screens take priority. */
export function useAndroidWorkspaceBack(tab: WorkspaceTab) {
  const workspace = useWorkspaceTabs();
  const dispatch = workspace?.dispatch;
  const isTabActive = workspace?.isTabActive;
  const returnToList = useWorkspaceListNavigation(tab);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      // A detail opened from the Inbox keeps the Inbox selected in the rail and the sidebar.
      if (!isTabActive?.("inbox")) dispatch?.({ type: "select", tab });
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        if (Keyboard.isVisible()) Keyboard.dismiss();
        else returnToList();
        return true;
      });
      return () => subscription.remove();
    }, [returnToList, dispatch, isTabActive, tab]),
  );
  return returnToList;
}
