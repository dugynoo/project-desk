import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDrafts, pruneDrafts, withDraft } from "./drafts.ts";

test("a draft is kept per session and an empty one is removed", () => {
  let d = withDraft({}, "a", "ahoj");
  d = withDraft(d, "b", "druhá");
  assert.deepEqual(d, { a: "ahoj", b: "druhá" });
  assert.deepEqual(withDraft(d, "a", ""), { b: "druhá" });
  assert.deepEqual(withDraft(d, "a", "   "), { b: "druhá" }, "only spaces is no draft");
});

test("stored drafts survive only as strings", () => {
  assert.deepEqual(parseDrafts('{"a":"x","b":5,"c":""}'), { a: "x" });
  assert.deepEqual(parseDrafts("not json"), {});
  assert.deepEqual(parseDrafts(null), {});
  assert.deepEqual(parseDrafts("[1]"), {});
});

test("drafts of sessions that are gone are dropped", () => {
  assert.deepEqual(pruneDrafts({ a: "x", gone: "y" }, ["a", "b"]), { a: "x" });
});
