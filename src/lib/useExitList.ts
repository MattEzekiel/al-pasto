import { useEffect, useState } from "react";

export type ExitEntry<T> = { item: T; key: string; leaving: boolean };

/**
 * Reconcile the rendered list against the source list: surviving entries take
 * the fresh item, entries whose id is gone flip to `leaving` **in place**, and
 * genuinely new items append.
 *
 * Pure and exported so `scripts/validate-exitlist.mjs` can assert it.
 *
 * ponytail: append-order only - a source list that reorders will not animate
 * the move. Nothing here reorders: host.ts appends players and anonymize.ts
 * map-projects them, toasts append. Reach for a FLIP hook if that changes.
 */
export function mergeExitEntries<T extends { id: string }>(
  prev: ExitEntry<T>[],
  items: T[],
): ExitEntry<T>[] {
  const live = new Map(items.map((i) => [i.id, i]));
  const known = new Set(prev.map((e) => e.key));
  return [
    ...prev.map((e) => {
      const item = live.get(e.key);
      return item
        ? { item, key: e.key, leaving: false }
        : { ...e, leaving: true };
    }),
    ...items
      .filter((i) => !known.has(i.id))
      .map((item) => ({ item, key: item.id, leaving: false })),
  ];
}

/**
 * Minimal AnimatePresence replacement. An item removed from `items` stays in
 * the returned list with `leaving: true` until the caller reports that its exit
 * animation finished (wire the returned dropper to `onAnimationEnd`).
 */
export function useExitList<T extends { id: string }>(
  items: T[],
): [ExitEntry<T>[], (id: string) => void] {
  const [entries, setEntries] = useState<ExitEntry<T>[]>(() =>
    items.map((item) => ({ item, key: item.id, leaving: false })),
  );

  useEffect(() => {
    setEntries((prev) => mergeExitEntries(prev, items));
  }, [items]);

  return [
    entries,
    (id) => setEntries((prev) => prev.filter((e) => e.key !== id)),
  ];
}
