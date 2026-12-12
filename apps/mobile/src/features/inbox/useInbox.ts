import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  PullRequestListInput,
  PullRequestListResult,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { composerPullRequests } from "../../state/pull-requests";
import { environmentServerConfigsAtom, threadListEnvironmentsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { DEFAULT_PR_LIST_CONTROLS, PR_LIST_PAGE_SIZE } from "../pull-requests/pullRequestList";
import {
  inboxItemsAreEqual,
  inboxPullRequestItems,
  inboxThreadItems,
  nextInboxWakeAt,
  sortInboxItems,
  type InboxItem,
} from "./inboxItems";

const EMPTY: readonly InboxItem[] = [];

/**
 * The Pull requests tab's unfiltered first page, keyed in the same property order, so the Inbox
 * and that tab share one cached query instead of asking the host twice.
 */
const INBOX_PULL_REQUEST_INPUT: PullRequestListInput = {
  state: DEFAULT_PR_LIST_CONTROLS.state,
  involvement: DEFAULT_PR_LIST_CONTROLS.involvement,
  filters: DEFAULT_PR_LIST_CONTROLS.filters,
  limit: PR_LIST_PAGE_SIZE,
};

let previousPullRequestItems: readonly InboxItem[] = EMPTY;
/** Pull requests that are the owner's move, across every environment that lists them. */
const inboxPullRequestItemsAtom = Atom.make((get) => {
  const sources: { environmentId: EnvironmentId; result: PullRequestListResult }[] = [];
  const environmentIds = [...get(environmentServerConfigsAtom)]
    .filter(([, config]) => config.environment.capabilities.pullRequests === true)
    .map(([environmentId]) => environmentId)
    .sort((left, right) => left.localeCompare(right));
  for (const environmentId of environmentIds) {
    const result = Option.getOrNull(
      AsyncResult.value(
        get(composerPullRequests.list({ environmentId, input: INBOX_PULL_REQUEST_INPUT })),
      ),
    );
    if (result) sources.push({ environmentId, result });
  }
  const next = inboxPullRequestItems(sources);
  if (inboxItemsAreEqual(previousPullRequestItems, next)) return previousPullRequestItems;
  previousPullRequestItems = next;
  return next;
}).pipe(Atom.withLabel("mobile-inbox-pull-requests"));

/**
 * Thread shells change many times a second while agents stream; this reads them outside React
 * and only renders when the Inbox's own rows change.
 */
function useInboxThreadItems(): readonly InboxItem[] {
  const registry = use(RegistryContext);
  const { settlementEnvironmentIds, snoozeEnvironmentIds } = useAtomValue(
    threadListEnvironmentsAtom,
  );
  const queuedThreadKeys = useAtomValue(queuedThreadKeysAtom);
  // Only snooze classification reads the clock; it moves when a snooze ends.
  const [now, setNow] = useState(() => new Date().toISOString());
  const held = useRef<{ readonly items: readonly InboxItem[]; readonly wakeAt: string | null }>({
    items: EMPTY,
    wakeAt: null,
  });
  const subscribe = useCallback(
    (onChange: () => void) =>
      registry.subscribe(environmentThreadShells.navigationThreadShellsAtom, onChange),
    [registry],
  );
  const snapshot = useSyncExternalStore(subscribe, () => {
    const threads = registry.get(environmentThreadShells.navigationThreadShellsAtom);
    const items = inboxThreadItems(threads, {
      now,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      queuedThreadKeys,
    });
    const wakeAt = nextInboxWakeAt(threads, now);
    const current = held.current;
    const sameItems = inboxItemsAreEqual(current.items, items);
    if (!sameItems || current.wakeAt !== wakeAt)
      held.current = { items: sameItems ? current.items : items, wakeAt };
    return held.current;
  });
  const { wakeAt } = snapshot;
  useEffect(() => {
    if (wakeAt === null) return;
    const delayMs = Math.min(Math.max(0, Date.parse(wakeAt) - Date.now()) + 50, 2_147_483_647);
    const id = setTimeout(() => setNow(new Date().toISOString()), delayMs);
    return () => clearTimeout(id);
  }, [wakeAt]);
  return snapshot.items;
}

/** Everything waiting on the owner, in Inbox order. Shared by the Inbox list and its badge. */
export function useInbox(): readonly InboxItem[] {
  const threadItems = useInboxThreadItems();
  const pullRequestItems = useAtomValue(inboxPullRequestItemsAtom);
  return useMemo(
    () =>
      threadItems.length || pullRequestItems.length
        ? sortInboxItems([...threadItems, ...pullRequestItems])
        : EMPTY,
    [threadItems, pullRequestItems],
  );
}
