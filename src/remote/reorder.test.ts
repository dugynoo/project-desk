import { test } from "node:test";
import assert from "node:assert/strict";
import { dropTarget, reorder } from "./reorder.ts";

const rows = [{ id: "a", top: 0, bottom: 10 }, { id: "b", top: 10, bottom: 20 }, { id: "c", top: 20, bottom: 30 }];

test("dropTarget picks the row under the pointer and its half", () => {
  assert.deepEqual(dropTarget(rows, 17, "a"), { to: "b", after: true });
  assert.deepEqual(dropTarget(rows, 12, "a"), { to: "b", after: false });
});

test("dropTarget ignores a pointer above the first or below the last row", () => {
  assert.equal(dropTarget(rows, 30, "a"), null);
  assert.equal(dropTarget(rows, 99, "a"), null);
  assert.equal(dropTarget(rows, -5, "c"), null);
  assert.deepEqual(dropTarget(rows, 29, "a"), { to: "c", after: true });
  assert.deepEqual(dropTarget(rows, 0, "c"), { to: "a", after: false });
});

test("dropTarget never targets the dragged row itself", () => {
  assert.equal(dropTarget(rows, 5, "a"), null);
  assert.equal(dropTarget([], 5, "a"), null);
});

test("reorder moves an item before or after another", () => {
  const [a, b, c] = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(reorder([a, b, c], "a", "c", true), [b, c, a]);
  assert.deepEqual(reorder([a, b, c], "c", "a", false), [c, a, b]);
  const list = [a, b, c];
  assert.equal(reorder(list, "x", "a", false), list);
  assert.equal(reorder(list, "a", "a", false), list);
});
