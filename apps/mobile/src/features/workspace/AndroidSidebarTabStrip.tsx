import { CommonActions, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { Keyboard, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { androidWorkspaceNavigationState } from "../../lib/android-workspace-navigation";
import { cn } from "../../lib/cn";
import { useBoardWaitingCount } from "../board/useBoardState";
import { useInbox } from "../inbox/useInbox";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

const TABS: ReadonlyArray<{ readonly key: WorkspaceTab; readonly label: string }> = [
  { key: "inbox", label: "Inbox" },
  { key: "threads", label: "Threads" },
  { key: "board", label: "Board" },
  { key: "pullRequests", label: "PRs" },
];

/**
 * Compact segmented tab switcher embedded inside the sidebar header on medium
 * Android foldables (600–839dp, e.g. Galaxy Z Fold / Pixel Fold), reclaiming
 * the 80dp far-left vertical Navigation Rail for wider reading & diff panes.
 */
export function AndroidSidebarTabStrip(props: { readonly onSelect?: () => void }) {
  const workspace = useWorkspaceTabs();
  const navigation = useNavigation();
  const inboxCount = useInbox().length;
  const boardCount = useBoardWaitingCount();

  if (!workspace) return null;

  return (
    <View
      testID="android-sidebar-tab-strip"
      className="mx-2 mb-1.5 flex-row items-center gap-1 rounded-2xl bg-subtle p-1"
    >
      {TABS.map((item) => {
        const active = workspace.state.selectedTab === item.key;
        const badge = item.key === "inbox" ? inboxCount : item.key === "board" ? boardCount : 0;
        return (
          <Pressable
            key={item.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            accessibilityLabel={badge > 0 ? `${item.label}, ${badge} waiting` : item.label}
            onPress={() => {
              Keyboard.dismiss();
              void Haptics.selectionAsync();
              if (item.key !== workspace.state.selectedTab) {
                workspace.dispatch({ type: "select", tab: item.key });
                navigation.dispatch((state) =>
                  state.routeNames.includes("Home")
                    ? CommonActions.reset(androidWorkspaceNavigationState(state))
                    : CommonActions.navigate({ name: "Home" }),
                );
              }
              props.onSelect?.();
            }}
            className={cn(
              "min-h-[48px] flex-1 flex-row items-center justify-center gap-1 rounded-xl px-1.5 py-1.5 active:opacity-80",
              active ? "bg-card" : "bg-transparent",
            )}
          >
            <Text
              numberOfLines={1}
              className={cn(
                "text-2xs font-t3-bold",
                active ? "text-foreground" : "text-foreground-muted",
              )}
            >
              {item.label}
            </Text>
            {badge > 0 ? (
              <View
                className={cn(
                  "min-w-[16px] items-center justify-center rounded-full px-1 py-0.5",
                  active ? "bg-primary" : "bg-card",
                )}
              >
                <Text
                  className={cn(
                    "text-3xs font-t3-bold tabular-nums",
                    active ? "text-primary-foreground" : "text-foreground-muted",
                  )}
                >
                  {badge > 99 ? "99+" : badge}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}
