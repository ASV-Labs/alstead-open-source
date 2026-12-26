import { useAtom } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo } from "react";
import { Pressable, View } from "react-native";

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

/** Remember whether the user expanded the Bots shelf while navigating between tabs/threads. */
const homeBotsShelfExpandedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:home:bots-shelf-expanded"),
);

export type HomeBotsListItem =
  | {
      readonly type: "v2-bots-header";
      readonly key: "botsHeader";
      readonly botCount: number;
      readonly totalOpenCards: number;
      readonly totalWaitingCount: number;
      readonly expanded: boolean;
    }
  | {
      readonly type: "v2-bot-row";
      readonly key: string;
      readonly item: BoardBotSummaryItem;
    }
  | {
      readonly type: "v2-bots-open-board";
      readonly key: "v2-bots-open-board";
    };

export function isHomeBotsListItem(item: { readonly type: string }): item is HomeBotsListItem {
  return (
    item.type === "v2-bots-header" ||
    item.type === "v2-bot-row" ||
    item.type === "v2-bots-open-board"
  );
}

export function homeBotsListItemsAreEqual(
  previous: HomeBotsListItem,
  next: HomeBotsListItem,
): boolean {
  if (previous.type !== next.type) return false;
  if (previous.type === "v2-bots-header" && next.type === "v2-bots-header") {
    return (
      previous.botCount === next.botCount &&
      previous.totalOpenCards === next.totalOpenCards &&
      previous.totalWaitingCount === next.totalWaitingCount &&
      previous.expanded === next.expanded
    );
  }
  if (previous.type === "v2-bot-row" && next.type === "v2-bot-row") {
    return (
      previous.key === next.key &&
      previous.item.agent.name === next.item.agent.name &&
      previous.item.agent.job === next.item.agent.job &&
      previous.item.agent.paused === next.item.agent.paused &&
      previous.item.counts.waitingOnYou === next.item.counts.waitingOnYou &&
      previous.item.counts.total === next.item.counts.total &&
      previous.item.light?.dotColor === next.item.light?.dotColor &&
      previous.item.light?.word === next.item.light?.word
    );
  }
  return true;
}

/**
 * Returns first-class `LegendList` rows for the collapsible Bots shelf so
 * expanding/collapsing never resizes `ListHeaderComponent` or clips the first
 * thread row (Fable P2-4).
 */
export function useHomeBotsListItems(enabled: boolean) {
  const { bots, totalOpenCards, totalWaitingCount } = useAllBoardBotsSummary();
  const { setSelectedEnvironmentId, setViewTab, setInspection } = useBoardSelectionControls();
  const workspace = useWorkspaceTabs();
  const [expanded, setExpanded] = useAtom(homeBotsShelfExpandedAtom);

  const openBoard = useCallback(
    (item?: BoardBotSummaryItem) => {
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
    },
    [setInspection, setSelectedEnvironmentId, setViewTab, workspace],
  );

  const toggleExpanded = useCallback(() => {
    void Haptics.selectionAsync();
    setExpanded((current) => !current);
  }, [setExpanded]);

  const items = useMemo<readonly HomeBotsListItem[]>(() => {
    if (!enabled || (bots.length === 0 && totalOpenCards === 0)) {
      return [];
    }
    const rows: HomeBotsListItem[] = [
      {
        type: "v2-bots-header",
        key: "botsHeader",
        botCount: bots.length,
        totalOpenCards,
        totalWaitingCount,
        expanded,
      },
    ];
    if (expanded) {
      for (const bot of bots) {
        rows.push({
          type: "v2-bot-row",
          key: `v2-bot-row:${bot.key}`,
          item: bot,
        });
      }
      rows.push({
        type: "v2-bots-open-board",
        key: "v2-bots-open-board",
      });
    }
    return rows;
  }, [bots, enabled, expanded, totalOpenCards, totalWaitingCount]);

  return { items, toggleExpanded, openBoard };
}

export function HomeBotsListRow(props: {
  readonly item: HomeBotsListItem;
  readonly sidebar?: boolean;
  readonly onToggleExpanded: () => void;
  readonly onOpenBoard: (item?: BoardBotSummaryItem) => void;
}) {
  const horizontalPadding = props.sidebar ? "px-3" : "px-4";
  const { item } = props;

  if (item.type === "v2-bots-header") {
    return (
      <Pressable
        testID="home-bots-shelf"
        accessibilityRole="button"
        accessibilityLabel={`Bots, ${item.botCount} ${item.botCount === 1 ? "bot" : "bots"}${
          item.totalWaitingCount > 0 ? `, ${item.totalWaitingCount} waiting` : ""
        }`}
        accessibilityHint={item.expanded ? "Collapses the bots list." : "Expands the bots list."}
        accessibilityState={{ expanded: item.expanded }}
        onPress={props.onToggleExpanded}
        className={cn(
          "min-h-[48px] flex-row items-center gap-2.5 py-2 active:opacity-70",
          horizontalPadding,
        )}
      >
        <Text
          className={cn(
            "text-xs font-t3-medium",
            props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
          )}
        >
          {item.expanded ? "Bots" : `Bots (${item.botCount})`}
        </Text>

        {item.totalOpenCards > 0 ? (
          <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5">
            {item.totalWaitingCount > 0 ? (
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
              {item.totalWaitingCount > 0
                ? `${item.totalWaitingCount}\u00A0waiting`
                : `${item.totalOpenCards}\u00A0cards`}
            </Text>
          </View>
        ) : null}

        <View className={cn("h-px flex-1", props.sidebar ? "bg-drawer-border" : "bg-border")} />

        <SymbolView
          name="chevron.down"
          size={11}
          tintColorClassName={
            props.sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: item.expanded ? "180deg" : "0deg" }] }}
        />
      </Pressable>
    );
  }

  if (item.type === "v2-bot-row") {
    const bot = item.item;
    const statusWord = bot.light?.word ?? (bot.agent.paused ? "Paused" : "Idle");
    return (
      <View className={cn("pb-1.5", horizontalPadding)}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${bot.agent.name}, ${bot.agent.job}, ${bot.counts.total} cards`}
          onPress={() => props.onOpenBoard(bot)}
          className="min-h-[56px] flex-row items-center gap-2.5 rounded-2xl border border-border bg-card px-3 py-2.5 active:opacity-80"
        >
          <AgentFace
            face={bot.agent.face}
            size={34}
            statusDotColor={bot.light?.dotColor ?? STATUS_LIGHT_COLORS.idle}
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="flex-row items-center justify-between gap-1.5">
              <Text className="flex-1 text-sm font-t3-bold text-foreground" numberOfLines={1}>
                {bot.agent.name}
              </Text>
              {bot.counts.waitingOnYou > 0 ? (
                <View className="rounded-full bg-warning-surface px-2 py-0.5">
                  <Text className="text-3xs font-t3-bold text-warning-foreground">
                    {bot.counts.waitingOnYou} waiting
                  </Text>
                </View>
              ) : (
                <Text className="text-3xs font-t3-medium text-foreground-muted">{statusWord}</Text>
              )}
            </View>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {bot.agent.job}
            </Text>
          </View>
        </Pressable>
      </View>
    );
  }

  return (
    <View className={cn("pb-2.5 pt-0.5", horizontalPadding)}>
      <Pressable
        accessibilityRole="button"
        onPress={() => props.onOpenBoard()}
        className="min-h-[48px] flex-row items-center justify-center gap-1 rounded-xl bg-subtle px-3 py-2 active:opacity-75"
      >
        <Text className="text-xs font-t3-medium text-foreground">Open Board</Text>
        <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
}

/**
 * Standalone Bots shelf for empty-list views where no LegendList is mounted.
 */
export function HomeBotsStrip(props: { readonly sidebar?: boolean }) {
  const { items, toggleExpanded, openBoard } = useHomeBotsListItems(true);
  if (items.length === 0) return null;
  return (
    <View className={props.sidebar ? "pt-1" : undefined}>
      {items.map((item) => (
        <HomeBotsListRow
          key={item.key}
          item={item}
          sidebar={props.sidebar}
          onToggleExpanded={toggleExpanded}
          onOpenBoard={openBoard}
        />
      ))}
    </View>
  );
}
