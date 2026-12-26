import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  type Dispatch,
  type ReactNode,
} from "react";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  type WorkspaceTab,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
} from "./workspace-tabs-state";

export interface WorkspaceScrollAnchor {
  readonly key: string;
  readonly viewOffset: number;
}

const workspaceTabSelectListeners = new Set<(tab: WorkspaceTab) => void>();
const workspaceTabChangeListeners = new Set<(tab: WorkspaceTab) => void>();
let currentWorkspaceTab: WorkspaceTab = "threads";

export function dispatchWorkspaceTabSelect(tab: WorkspaceTab): void {
  for (const listener of workspaceTabSelectListeners) {
    listener(tab);
  }
}

export function getCurrentWorkspaceTab(): WorkspaceTab {
  return currentWorkspaceTab;
}

export function subscribeWorkspaceTabChange(listener: (tab: WorkspaceTab) => void): () => void {
  workspaceTabChangeListeners.add(listener);
  return () => {
    workspaceTabChangeListeners.delete(listener);
  };
}

export const WorkspaceTabsContext = createContext<{
  readonly state: WorkspaceTabsState;
  readonly dispatch: Dispatch<WorkspaceTabsAction>;
  readonly isTabActive: (tab: WorkspaceTab) => boolean;
  readonly bottomClearance: number;
  readonly getScrollOffset: (tab: WorkspaceTab) => number;
  readonly recordScrollOffset: (tab: WorkspaceTab, offset: number) => void;
  readonly getScrollAnchor: (tab: WorkspaceTab) => WorkspaceScrollAnchor | undefined;
  readonly recordScrollAnchor: (tab: WorkspaceTab, anchor: WorkspaceScrollAnchor) => void;
} | null>(null);

export function useWorkspaceTabs() {
  return use(WorkspaceTabsContext);
}

/** The tab controller and its list screens share state across native container changes. */
export function WorkspaceTabsProvider(props: { readonly children: ReactNode }) {
  const [state, dispatch] = useReducer(workspaceTabsReducer, undefined, initialWorkspaceTabsState);
  const activeTab = useRef(state.selectedTab);
  useLayoutEffect(() => {
    activeTab.current = state.selectedTab;
    currentWorkspaceTab = state.selectedTab;
    for (const listener of workspaceTabChangeListeners) {
      listener(state.selectedTab);
    }
  }, [state.selectedTab]);
  useEffect(() => {
    const listener = (tab: WorkspaceTab) => {
      dispatch({ type: "select", tab });
    };
    workspaceTabSelectListeners.add(listener);
    return () => {
      workspaceTabSelectListeners.delete(listener);
    };
  }, []);
  const isTabActive = useCallback((tab: WorkspaceTab) => activeTab.current === tab, []);
  const scrollOffsets = useRef({ inbox: 0, threads: 0, board: 0, pullRequests: 0 });
  const scrollAnchors = useRef<Partial<Record<WorkspaceTab, WorkspaceScrollAnchor>>>({});
  const getScrollOffset = useCallback((tab: WorkspaceTab) => scrollOffsets.current[tab], []);
  const recordScrollOffset = useCallback((tab: WorkspaceTab, offset: number) => {
    scrollOffsets.current[tab] = offset;
  }, []);
  const getScrollAnchor = useCallback((tab: WorkspaceTab) => scrollAnchors.current[tab], []);
  const recordScrollAnchor = useCallback((tab: WorkspaceTab, anchor: WorkspaceScrollAnchor) => {
    scrollAnchors.current[tab] = anchor;
  }, []);
  const context = useMemo(
    () => ({
      state,
      dispatch,
      isTabActive,
      bottomClearance: 0,
      getScrollOffset,
      recordScrollOffset,
      getScrollAnchor,
      recordScrollAnchor,
    }),
    [state, isTabActive, getScrollOffset, recordScrollOffset, getScrollAnchor, recordScrollAnchor],
  );
  return <WorkspaceTabsContext value={context}>{props.children}</WorkspaceTabsContext>;
}
