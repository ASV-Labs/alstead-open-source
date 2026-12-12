import { useAtom, useAtomValue } from "@effect/atom-react";
import type {
  AgentBoardMutation,
  AgentBoardSnapshot,
  AgentId,
  AlsteadBoardSyncStatus,
  BoardCardId,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useMemo } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments, workspaceConnections } from "../../state/workspace";
import {
  pickDefaultBoardEnvironmentId,
  summarizeBoardBots,
  waitingOnYouCardCount,
  type BoardBotSummaryItem,
  type BoardViewTab,
} from "./boardLogic";

const EMPTY_SNAPSHOT: AgentBoardSnapshot = {
  agents: [],
  cards: [],
  projectSettings: [],
};

export type BoardInspectionTarget =
  | { readonly kind: "overview" }
  | { readonly kind: "bot"; readonly agentId: AgentId }
  | { readonly kind: "card"; readonly cardId: BoardCardId }
  | { readonly kind: "onlineCard"; readonly cardId: string };

export const boardSelectedEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:board:selected-environment-id"),
);

export const boardSelectedProjectIdAtom = Atom.make<ProjectId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:board:selected-project-id"),
);

export const boardViewTabAtom = Atom.make<BoardViewTab>("bots").pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:board:view-tab"),
);

export const boardSelectedAgentFilterAtom = Atom.make<AgentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:board:selected-agent-filter"),
);

export const boardInspectionAtom = Atom.make<BoardInspectionTarget>({ kind: "overview" }).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:board:inspection"),
);

interface BoardEnvironmentEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connectionState: string;
  readonly isEnabled: boolean;
  readonly snapshot: AgentBoardSnapshot | null;
  readonly syncStatus: AlsteadBoardSyncStatus | null;
}

const allBoardEnvironmentsAtom = Atom.make((get): ReadonlyArray<BoardEnvironmentEntry> => {
  const environments = get(workspaceConnections.environmentsAtom);
  return environments
    .filter((entry) => entry.isEnabled)
    .map((entry) => {
      const shouldQuery = entry.connectionState === "connected";
      const boardResult = shouldQuery
        ? get(serverEnvironment.agentBoardLive({ environmentId: entry.environmentId, input: {} }))
        : AsyncResult.initial<AgentBoardSnapshot, never>(false);
      const syncResult = shouldQuery
        ? get(
            serverEnvironment.alsteadBoardSyncStatus({
              environmentId: entry.environmentId,
              input: {},
            }),
          )
        : AsyncResult.initial<AlsteadBoardSyncStatus, never>(false);
      return {
        environmentId: entry.environmentId,
        environmentLabel: entry.environmentLabel,
        connectionState: entry.connectionState,
        isEnabled: entry.isEnabled,
        snapshot: Option.getOrNull(AsyncResult.value(boardResult)),
        syncStatus: Option.getOrNull(AsyncResult.value(syncResult)),
      };
    });
}).pipe(Atom.withLabel("mobile:board:all-environments"));

export type { BoardBotSummaryItem };

export function usePrimaryBoardEnvironmentId(): EnvironmentId | null {
  const entries = useAtomValue(allBoardEnvironmentsAtom);
  const selectedEnvironmentId = useAtomValue(boardSelectedEnvironmentIdAtom);
  const workspaceEnvironments = useWorkspaceEnvironments();

  return useMemo(() => {
    if (
      selectedEnvironmentId &&
      entries.some(
        (entry) =>
          entry.environmentId === selectedEnvironmentId && entry.connectionState === "connected",
      )
    ) {
      return selectedEnvironmentId;
    }

    const snapshots = new Map(
      entries.map((entry) => [
        entry.environmentId,
        { snapshot: entry.snapshot, syncStatus: entry.syncStatus },
      ]),
    );
    const picked = pickDefaultBoardEnvironmentId(entries, snapshots);
    if (picked) return picked;

    const first = workspaceEnvironments.find((entry) => entry.isEnabled);
    return first?.environmentId ?? null;
  }, [entries, selectedEnvironmentId, workspaceEnvironments]);
}

export function useBoardEnvironmentChoices(): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connectionState: string;
  readonly activeAgentCount: number;
  readonly openCardCount: number;
  readonly waitingCount: number;
}> {
  const entries = useAtomValue(allBoardEnvironmentsAtom);
  return useMemo(
    () =>
      entries
        .filter((entry) => entry.connectionState === "connected")
        .map((entry) => {
          const activeAgentCount =
            entry.snapshot?.agents.filter((agent) => !agent.retired).length ?? 0;
          const openCardCount =
            (entry.snapshot?.cards.filter((card) => card.status !== "archived").length ?? 0) +
            (entry.syncStatus?.configured ? entry.syncStatus.alsteadCards.length : 0);
          const waitingCount =
            waitingOnYouCardCount(entry.snapshot) +
            (entry.syncStatus?.configured
              ? entry.syncStatus.alsteadCards.filter((card) => card.status === "waiting_you").length
              : 0);
          return {
            environmentId: entry.environmentId,
            environmentLabel: entry.environmentLabel,
            connectionState: entry.connectionState,
            activeAgentCount,
            openCardCount,
            waitingCount,
          };
        }),
    [entries],
  );
}

/** Lightweight hook for tab badges across all connected computers. */
export function useBoardWaitingCount(): number {
  const entries = useAtomValue(allBoardEnvironmentsAtom);
  return useMemo(() => {
    let total = 0;
    for (const entry of entries) {
      if (entry.connectionState !== "connected") continue;
      total += waitingOnYouCardCount(entry.snapshot);
      if (entry.syncStatus?.configured) {
        total += entry.syncStatus.alsteadCards.filter(
          (card) => card.status === "waiting_you",
        ).length;
      }
    }
    return total;
  }, [entries]);
}

/** Summarizes every active bot + its card counts across all connected computers. */
export function useAllBoardBotsSummary(): {
  readonly bots: ReadonlyArray<BoardBotSummaryItem>;
  readonly totalOpenCards: number;
  readonly totalWaitingCount: number;
} {
  const entries = useAtomValue(allBoardEnvironmentsAtom);
  return useMemo(() => summarizeBoardBots(entries), [entries]);
}

export function useBoardSelectionControls() {
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useAtom(boardSelectedEnvironmentIdAtom);
  const [selectedProjectId, setSelectedProjectId] = useAtom(boardSelectedProjectIdAtom);
  const [viewTab, setViewTab] = useAtom(boardViewTabAtom);
  const [selectedAgentFilterId, setSelectedAgentFilterId] = useAtom(boardSelectedAgentFilterAtom);
  const [inspection, setInspection] = useAtom(boardInspectionAtom);

  return {
    selectedEnvironmentId,
    setSelectedEnvironmentId,
    selectedProjectId,
    setSelectedProjectId,
    viewTab,
    setViewTab,
    selectedAgentFilterId,
    setSelectedAgentFilterId,
    inspection,
    setInspection,
  };
}

export function useBoardState(environmentId: EnvironmentId | null) {
  const boardQuery = useEnvironmentQuery(
    environmentId ? serverEnvironment.agentBoardLive({ environmentId, input: {} }) : null,
  );
  const syncQuery = useEnvironmentQuery(
    environmentId ? serverEnvironment.alsteadBoardSyncStatus({ environmentId, input: {} }) : null,
  );
  const mutateCommand = useAtomCommand(serverEnvironment.mutateAgentBoard, {
    label: "board change",
  });
  const decideOnlineCommand = useAtomCommand(serverEnvironment.decideAlsteadBoardCard, {
    label: "board decision",
  });
  const configureSyncCommand = useAtomCommand(serverEnvironment.configureAlsteadBoardSync, {
    label: "board sync configuration",
  });
  const clearSyncCommand = useAtomCommand(serverEnvironment.clearAlsteadBoardSync, {
    label: "board sync disconnect",
  });

  const mutate = useCallback(
    async (input: AgentBoardMutation): Promise<boolean> => {
      if (!environmentId) return false;
      const result = await mutateCommand({ environmentId, input });
      return result._tag === "Success";
    },
    [environmentId, mutateCommand],
  );

  const openAgentChat = useCallback(
    async (agentId: AgentId, projectId: ProjectId) => {
      if (!environmentId) return null;
      const result = await mutateCommand({
        environmentId,
        input: { type: "openAgentChat", input: { id: agentId, projectId } },
      });
      if (result._tag !== "Success") return null;
      const chat = result.value.snapshot.agents
        .find((candidate) => candidate.id === agentId)
        ?.chats?.find((entry) => entry.projectId === projectId);
      return chat?.threadId ?? null;
    },
    [environmentId, mutateCommand],
  );

  const decideOnlineCard = useCallback(
    async (cardId: string, decision: "accept" | "send_back", note?: string): Promise<boolean> => {
      if (!environmentId) return false;
      const result = await decideOnlineCommand({
        environmentId,
        input: { cardId, decision, ...(note ? { note } : {}) },
      });
      if (result._tag === "Success") {
        void syncQuery.refresh();
        return true;
      }
      return false;
    },
    [environmentId, decideOnlineCommand, syncQuery],
  );

  const configureBoardSync = useCallback(
    async (input: { alsteadUrl: string; computer: string; key: string }): Promise<boolean> => {
      if (!environmentId) return false;
      const result = await configureSyncCommand({ environmentId, input });
      if (result._tag === "Success") {
        void syncQuery.refresh();
        return true;
      }
      return false;
    },
    [configureSyncCommand, environmentId, syncQuery],
  );

  const clearBoardSync = useCallback(async (): Promise<boolean> => {
    if (!environmentId) return false;
    const result = await clearSyncCommand({ environmentId, input: {} });
    if (result._tag === "Success") {
      void syncQuery.refresh();
      return true;
    }
    return false;
  }, [clearSyncCommand, environmentId, syncQuery]);

  return {
    environmentId,
    snapshot: boardQuery.data ?? EMPTY_SNAPSHOT,
    isLoading: boardQuery.isPending && !boardQuery.data,
    error: boardQuery.error ?? null,
    syncStatus: syncQuery.data ?? null,
    refreshSync: syncQuery.refresh,
    mutate,
    openAgentChat,
    decideOnlineCard,
    configureBoardSync,
    clearBoardSync,
  };
}
