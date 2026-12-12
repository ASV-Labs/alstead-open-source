import * as Haptics from "expo-haptics";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { AgentFace } from "../board/AgentFace";
import { STATUS_LIGHT_COLORS } from "../board/boardLogic";
import {
  useAllBoardBotsSummary,
  useBoardSelectionControls,
  type BoardBotSummaryItem,
} from "../board/useBoardState";
import { useWorkspaceTabs } from "../workspace/WorkspaceTabsContext";

/**
 * Compact surface on the Threads home list so bots and their active card
 * counts are immediately visible from launch. Returns null when no connected
 * computer has hired bots or Board cards yet.
 */
export function HomeBotsStrip(props: { readonly sidebar?: boolean }) {
  const { bots, totalOpenCards, totalWaitingCount } = useAllBoardBotsSummary();
  const { setSelectedEnvironmentId, setViewTab, setInspection } = useBoardSelectionControls();
  const workspace = useWorkspaceTabs();

  if (bots.length === 0 && totalOpenCards === 0) return null;

  const openBoard = (item?: BoardBotSummaryItem) => {
    void Haptics.selectionAsync();
    if (item) {
      setSelectedEnvironmentId(item.environmentId);
      setViewTab("bots");
      setInspection({ kind: "bot", agentId: item.agent.id });
    } else {
      setViewTab("bots");
      setInspection({ kind: "overview" });
    }
    workspace?.dispatch({ type: "select", tab: "board" });
  };

  return (
    <View className={cn("gap-2 py-2", props.sidebar ? "pt-2.5" : null)}>
      <View
        className={cn(
          "flex-row items-center justify-between gap-2",
          props.sidebar ? "px-3" : "px-4",
        )}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open Bots Board, ${bots.length} bots, ${totalOpenCards} cards`}
          onPress={() => openBoard()}
          className="flex-row items-center gap-1.5 active:opacity-75"
        >
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Bots ({bots.length})
          </Text>
          {totalOpenCards > 0 ? (
            <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5">
              {totalWaitingCount > 0 ? (
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 999,
                    backgroundColor: STATUS_LIGHT_COLORS.waiting,
                  }}
                />
              ) : null}
              <Text className="text-2xs font-t3-medium text-foreground" numberOfLines={1}>
                {totalWaitingCount > 0
                  ? `${totalWaitingCount}\u00A0waiting`
                  : `${totalOpenCards}\u00A0cards`}
              </Text>
            </View>
          ) : null}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => openBoard()}
          className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-75"
        >
          <Text className="text-2xs font-t3-medium text-foreground">Open Board</Text>
          <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      </View>

      {bots.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingHorizontal: props.sidebar ? 12 : 16 }}
        >
          {bots.map((item) => {
            const activeCount = item.counts.waitingOnYou + item.counts.doing + item.counts.today;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                accessibilityLabel={`${item.agent.name}, ${item.agent.job}, ${item.counts.total} cards`}
                onPress={() => openBoard(item)}
                className="min-h-11 flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3 py-2 active:opacity-80"
              >
                <AgentFace
                  face={item.agent.face}
                  size={24}
                  statusDotColor={item.light?.dotColor ?? STATUS_LIGHT_COLORS.idle}
                />
                <View className="gap-0">
                  <Text className="text-xs font-t3-bold text-foreground" numberOfLines={1}>
                    {item.agent.name}
                  </Text>
                  <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                    {activeCount > 0
                      ? `${activeCount} active`
                      : item.counts.total > 0
                        ? `${item.counts.total} done`
                        : item.agent.job}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}
