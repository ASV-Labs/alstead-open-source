import { useLocation, useRouteContext, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect } from "react";

import { isElectron } from "./env";
import { useIsMobile } from "./hooks/useMediaQuery";
import { useEnvironments } from "./state/environments";

/**
 * Phones navigate as a stack: the thread list is the root screen, and a thread opens on top
 * of it with a Back control. Wider screens, and the desktop app at any width, keep the
 * sidebar beside the thread.
 */
export function usePhoneLayout(): boolean {
  return useIsMobile() && !isElectron;
}

/** `useIsMobile`'s breakpoint: below Tailwind's `md`. */
const PHONE_LAYOUT_MEDIA_QUERY = "(max-width: 767px)";

/**
 * Reads the phone layout now, outside render. For decisions that act once (like landing
 * navigation), where a render-time snapshot taken before the page's first layout can still
 * hold the browser's wide default viewport.
 */
export function readPhoneLayout(
  view: Pick<Window, "matchMedia"> = window,
  electron: boolean = isElectron,
): boolean {
  return !electron && view.matchMedia(PHONE_LAYOUT_MEDIA_QUERY).matches;
}

/**
 * Whether the index route shows the thread list as the phone root screen. A hosted app with
 * no environment yet keeps its connect onboarding there instead.
 */
export function usePhoneThreadListScreen(): boolean {
  const phoneLayout = usePhoneLayout();
  const onIndex = useLocation({ select: (location) => location.pathname === "/" });
  const hostedStatic = useRouteContext({
    from: "__root__",
    select: (context) => context.authGateState.status === "hosted-static",
  });
  const { isReady, environments } = useEnvironments();
  return phoneLayout && onIndex && !(hostedStatic && (!isReady || environments.length === 0));
}

/**
 * The router history index of the entry showing the thread list, while that entry is still
 * there. A page shown at or below that index means the list entry was replaced or left.
 */
export function nextThreadListHistoryIndex(
  recorded: number | null,
  current: { readonly index: number; readonly isThreadList: boolean },
): number | null {
  if (current.isThreadList) return current.index;
  if (recorded !== null && current.index <= recorded) return null;
  return recorded;
}

/**
 * Back from a thread steps through history when the list is the entry right below it, so the
 * list keeps the place it had. Otherwise (a deep link, or a thread opened from another
 * thread) the thread is replaced by the list, so system Back does not return to it.
 */
export function resolveThreadListBackAction(
  threadListIndex: number | null,
  currentIndex: number,
): "history-back" | "replace-with-list" {
  return threadListIndex !== null && threadListIndex === currentIndex - 1
    ? "history-back"
    : "replace-with-list";
}

let threadListHistoryIndex: number | null = null;

/** Mount once in the app shell, with the result of `usePhoneThreadListScreen`. */
export function useTrackThreadListHistoryIndex(isThreadList: boolean) {
  const index = useLocation({ select: (location) => location.state.__TSR_index });
  useEffect(() => {
    threadListHistoryIndex = nextThreadListHistoryIndex(threadListHistoryIndex, {
      index,
      isThreadList,
    });
  }, [index, isThreadList]);
}

export function useNavigateBackToThreadList() {
  const router = useRouter();
  return useCallback(() => {
    const action = resolveThreadListBackAction(
      threadListHistoryIndex,
      router.state.location.state.__TSR_index,
    );
    if (action === "history-back") {
      router.history.back();
      return;
    }
    void router.navigate({ to: "/", replace: true });
  }, [router]);
}
