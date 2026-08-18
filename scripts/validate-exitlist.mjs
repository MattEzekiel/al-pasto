/**
 * Exit-list reconciliation check — run with `npm run validate:exitlist`.
 *
 * `mergeExitEntries` is the whole of the AnimatePresence replacement, and its
 * failure modes are silent-ish in the UI: a row that never flips to `leaving`
 * never fades, a row that loses its slot jumps to the bottom of the list, and a
 * row re-marked `leaving` on every commit restarts its animation forever (so
 * `onAnimationEnd` fires in a loop and the node never unmounts).
 *
 * Exits non-zero with the failing assertion.
 */
import assert from "node:assert/strict";
import { mergeExitEntries } from "../src/lib/useExitList.ts";

const a = { id: "a", n: 1 };
const b = { id: "b", n: 1 };
const c = { id: "c", n: 1 };
const shape = (list) =>
  list.map((e) => `${e.key}${e.leaving ? "-" : "+"}`).join(",");

// Fresh list.
assert.equal(shape(mergeExitEntries([], [a, b])), "a+,b+");

// New item appends; existing entries keep their slot.
const two = mergeExitEntries([], [a, b]);
assert.equal(shape(mergeExitEntries(two, [a, b, c])), "a+,b+,c+");

// A removed middle item flips to leaving IN PLACE, not at the end.
const three = mergeExitEntries(two, [a, b, c]);
const gone = mergeExitEntries(three, [a, c]);
assert.equal(shape(gone), "a+,b-,c+");

// Still leaving on the next commit, and not duplicated.
assert.equal(shape(mergeExitEntries(gone, [a, c])), "a+,b-,c+");

// Surviving entries pick up the fresh item (a re-render must not show stale props).
const bumped = mergeExitEntries(gone, [{ id: "a", n: 2 }, c]);
assert.equal(bumped[0].item.n, 2);
assert.equal(
  bumped[1].item.n,
  1,
  "a leaving entry keeps the item it left with",
);

// An item that comes back while still fading revives in place rather than duplicating.
assert.equal(shape(mergeExitEntries(gone, [a, b, c])), "a+,b+,c+");

// Everything gone: all entries leave, none are dropped (the dropper does that).
assert.equal(shape(mergeExitEntries(three, [])), "a-,b-,c-");

console.log("Exit-list reconciliation passed (7 cases).");
