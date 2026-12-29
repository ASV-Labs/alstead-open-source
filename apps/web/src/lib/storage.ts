import { Debouncer } from "@tanstack/react-pacer";

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => R;
  removeItem: (name: string) => R;
}

export interface DeferredStorage<TValue> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: TValue) => void;
  removeItem: (name: string) => void;
  flush: () => void;
}

export function createMemoryStorage(): StateStorage {
  const store = new Map<string, string>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

function isStateStorage(
  storage: Partial<StateStorage> | null | undefined,
): storage is StateStorage {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

export function resolveStorage(storage: Partial<StateStorage> | null | undefined): StateStorage {
  return isStateStorage(storage) ? storage : createMemoryStorage();
}

/**
 * Safely read `globalThis.localStorage`. Reading the `localStorage` getter
 * itself throws `SecurityError` in sandboxed iframes and storage-blocked
 * browsing contexts, so fall back to an in-memory store instead of crashing.
 */
export function resolveLocalStorage(): StateStorage {
  try {
    return resolveStorage(typeof globalThis !== "undefined" ? globalThis.localStorage : undefined);
  } catch {
    return createMemoryStorage();
  }
}

export interface CreateDeferredStorageOptions {
  readonly onError?: (error: unknown) => void;
}

/** Keep the latest value and serialize it when the debounce fires or `flush` runs. */
export function createDeferredStorage<TValue>(
  baseStorage: Partial<StateStorage> | null | undefined,
  serialize: (value: TValue) => string,
  debounceMs: number = 300,
  options?: CreateDeferredStorageOptions,
): DeferredStorage<TValue> {
  const resolvedStorage = resolveStorage(baseStorage);
  const reportError = (error: unknown) => {
    if (options?.onError) {
      options.onError(error);
      return;
    }
    console.warn("[STORAGE] Deferred storage operation failed.", error);
  };
  const debouncedSetItem = new Debouncer(
    (name: string, value: TValue) => {
      try {
        resolvedStorage.setItem(name, serialize(value));
      } catch (error) {
        reportError(error);
      }
    },
    { wait: debounceMs },
  );

  return {
    getItem: (name) => {
      try {
        return resolvedStorage.getItem(name);
      } catch (error) {
        reportError(error);
        return null;
      }
    },
    setItem: (name, value) => {
      debouncedSetItem.maybeExecute(name, value);
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      // cancel() leaves the captured value in Pacer's lastArgs.
      debouncedSetItem.reset();
      try {
        resolvedStorage.removeItem(name);
      } catch (error) {
        reportError(error);
      }
    },
    flush: () => {
      debouncedSetItem.flush();
    },
  };
}
