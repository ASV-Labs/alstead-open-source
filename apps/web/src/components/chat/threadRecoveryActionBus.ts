import type { ScopedThreadRef } from "@t3tools/contracts";

const THREAD_RECOVERY_EVENT = "t3:thread-recovery";

/** Asks the chat view showing `ref` to resume or retry its failed turn. */
export function requestThreadRecovery(ref: ScopedThreadRef): void {
  window.dispatchEvent(new CustomEvent<ScopedThreadRef>(THREAD_RECOVERY_EVENT, { detail: ref }));
}

export function subscribeThreadRecovery(listener: (ref: ScopedThreadRef) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<ScopedThreadRef>).detail);
  window.addEventListener(THREAD_RECOVERY_EVENT, handle);
  return () => window.removeEventListener(THREAD_RECOVERY_EVENT, handle);
}
