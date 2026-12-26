type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  readonly callback: ResizeCallback;
  active: boolean;
}

interface Target {
  readonly subscriptions: Set<Subscription>;
  /** Subscribers that joined after the first delivery and still await their initial entry. */
  waiting: Set<Subscription> | null;
  last: ResizeObserverEntry | null;
}

let observer: ResizeObserver | null = null;
const targets = new Map<Element, Target>();
const pendingBatches = new Map<Subscription, Map<Element, ResizeObserverEntry>>();
let pendingFrame: number | null = null;

function cancelPendingFrame() {
  if (pendingFrame === null) return;
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(pendingFrame);
  }
  pendingFrame = null;
}

function flushPending() {
  pendingFrame = null;
  if (pendingBatches.size === 0) return;
  const batches = [...pendingBatches.entries()];
  pendingBatches.clear();
  for (const [subscription, entriesByTarget] of batches) {
    if (!subscription.active) continue;
    try {
      subscription.callback([...entriesByTarget.values()]);
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

function deliver(entries: readonly ResizeObserverEntry[]) {
  let enqueued = false;
  for (const entry of entries) {
    const target = targets.get(entry.target);
    if (!target) continue;
    let recipients = target.subscriptions;
    if (target.waiting) {
      // Re-observing for a new subscriber redelivers an unchanged size to everyone else too.
      const previous = target.last?.contentRect;
      if (
        previous?.width === entry.contentRect.width &&
        previous.height === entry.contentRect.height
      ) {
        recipients = target.waiting;
      }
      target.waiting = null;
    }
    target.last = entry;
    for (const subscription of recipients) {
      if (!subscription.active) continue;
      let batch = pendingBatches.get(subscription);
      if (!batch) {
        batch = new Map();
        pendingBatches.set(subscription, batch);
      }
      batch.set(entry.target, entry);
      enqueued = true;
    }
  }
  if (!enqueued) return;
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    if (pendingFrame === null) {
      pendingFrame = window.requestAnimationFrame(flushPending);
    }
    return;
  }
  flushPending();
}

/**
 * Observes element sizes on one shared ResizeObserver. Callbacks are coalesced
 * per frame and deferred via `requestAnimationFrame` so size-derived state and
 * layout updates run outside the ResizeObserver turn, avoiding "ResizeObserver
 * loop completed with undelivered notifications." errors. A callback gets one
 * call per frame with the latest entry for each changed target, starting with
 * an initial one each.
 */
export function observeResize(
  elements: Element | readonly Element[],
  callback: ResizeCallback,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const shared = (observer ??= new ResizeObserver(deliver));
  const subscription: Subscription = { callback, active: true };
  const observed: readonly Element[] = Array.isArray(elements) ? elements : [elements as Element];
  for (const element of observed) {
    const target = targets.get(element);
    if (!target) {
      targets.set(element, { subscriptions: new Set([subscription]), waiting: null, last: null });
      shared.observe(element);
      continue;
    }
    target.subscriptions.add(subscription);
    // An initial entry still pending reaches every subscriber; after it, only
    // observing afresh makes the browser report the current size again.
    if (!target.last) continue;
    (target.waiting ??= new Set()).add(subscription);
    shared.unobserve(element);
    shared.observe(element);
  }
  return () => {
    if (!subscription.active) return;
    subscription.active = false;
    pendingBatches.delete(subscription);
    if (pendingBatches.size === 0) cancelPendingFrame();
    const unobserved = observed.filter((element) => {
      const target = targets.get(element);
      if (!target?.subscriptions.delete(subscription)) return false;
      target.waiting?.delete(subscription);
      return target.subscriptions.size === 0 && targets.delete(element);
    });
    if (targets.size > 0) {
      for (const element of unobserved) shared.unobserve(element);
    } else {
      // A fresh observer next time also picks up a ResizeObserver a test stubbed since.
      observer?.disconnect();
      observer = null;
      cancelPendingFrame();
      pendingBatches.clear();
    }
  };
}
