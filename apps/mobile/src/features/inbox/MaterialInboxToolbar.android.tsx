import { useNavigation, useNavigationState } from "@react-navigation/native";
import { useEffect } from "react";
import { BackHandler, View } from "react-native";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { WorkspaceConnectionTitle } from "../home/WorkspaceConnectionTitle";
import { useWorkspaceTabs } from "../workspace/WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "../workspace/useAndroidWorkspaceNavigation";

/** The Inbox has nothing to search; Back returns to Threads, the root Back exits from. */
export function MaterialInboxToolbar() {
  const navigation = useNavigation();
  const workspace = useWorkspaceTabs()!;
  const { isTabActive } = workspace;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && workspace.state.selectedTab === "inbox";
  const selectTab = useSelectWorkspaceTab();
  useEffect(() => {
    if (!listFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens can keep effects alive after a detail route opens.
      const state = navigation.getState();
      if (!state || state.routes[state.index]?.name !== "Home" || !isTabActive("inbox"))
        return false;
      selectTab("threads");
      return true;
    });
    return () => subscription.remove();
  }, [listFocused, navigation, isTabActive, selectTab]);
  return (
    <AndroidScreenHeader
      title="Inbox"
      titleContent={
        <View className="min-w-0 flex-1 pl-3">
          <WorkspaceConnectionTitle
            grow
            brand={<CompactBrandTitle accessibilityLabel="Alstead, Inbox" />}
            onPress={() =>
              navigation.navigate("SettingsSheet", {
                screen: "SettingsContent",
                params: { screen: "SettingsEnvironments" },
              })
            }
          />
        </View>
      }
      actions={[
        {
          accessibilityLabel: "Open settings",
          icon: "gearshape",
          onPress: () =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "Settings" },
            }),
        },
      ]}
    />
  );
}
