import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

// Oldest marks drop first; a thread this old has long since settled where it is.
const MAX_AUTO_PLACED_THREADS = 2_000;

interface AutoPlacedThreadStoreState {
  /** Threads whose machine Auto machine selection chose, as scoped thread keys, oldest first. */
  threadKeys: string[];
  mark: (ref: ScopedThreadRef) => void;
  forget: (ref: ScopedThreadRef) => void;
}

/**
 * Which threads this client started on a machine Auto machine selection picked. A thread the
 * user started on a machine they chose stays off this list, so turning Auto off for a machine
 * moves only the threads Auto put there.
 */
const useAutoPlacedThreadStore = create<AutoPlacedThreadStoreState>()(
  persist(
    (set) => ({
      threadKeys: [],
      mark: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          if (state.threadKeys.includes(key)) return state;
          return { threadKeys: [...state.threadKeys, key].slice(-MAX_AUTO_PLACED_THREADS) };
        }),
      forget: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const threadKeys = state.threadKeys.filter((candidate) => candidate !== key);
          return threadKeys.length === state.threadKeys.length ? state : { threadKeys };
        }),
    }),
    {
      name: "t3code:auto-placed-threads:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 1,
      partialize: ({ threadKeys }) => ({ threadKeys }),
      merge: (persisted, current) => {
        const threadKeys = (persisted as { threadKeys?: unknown } | null)?.threadKeys;
        return {
          ...current,
          threadKeys: Array.isArray(threadKeys)
            ? threadKeys.filter((key): key is string => typeof key === "string")
            : [],
        };
      },
    },
  ),
);

export function readAutoPlacedThreadKeys(): ReadonlySet<string> {
  return new Set(useAutoPlacedThreadStore.getState().threadKeys);
}

export function markThreadAutoPlaced(ref: ScopedThreadRef): void {
  useAutoPlacedThreadStore.getState().mark(ref);
}

export function forgetThreadAutoPlaced(ref: ScopedThreadRef): void {
  useAutoPlacedThreadStore.getState().forget(ref);
}
