import { test } from "node:test";
import assert from "node:assert/strict";
import { createSubmitter } from "./submit.ts";
import { SUBMIT_RETRY_DELAYS_MS, type Session, type Status } from "./model.ts";

function harness(provider: Session["provider"], opts: { startsAfter?: number; typedAt?: number } = {}) {
  const s = { id: "s", provider, projectId: "p", title: "t", agentSessionId: "a" } as Session;
  const writes: string[] = [];
  /** Clock at each write. */
  const times: number[] = [];
  let clock = 0;
  let status: Status = "done";
  const submit = createSubmitter({
    session: id => (id === "s" ? s : undefined),
    statusOf: () => status,
    running: () => true,
    typedAt: () => opts.typedAt ?? 0,
    observable: () => true,
    write: async (_id, data) => { writes.push(data); times.push(clock); },
    sleep: async ms => {
      clock += ms;
      if (opts.startsAfter !== undefined && clock >= opts.startsAfter) status = "working";
    },
    now: () => clock,
  });
  return { submit, writes, times, enters: () => writes.filter(w => w === "\r").length };
}

test("Claude gets the paste and one Enter", async () => {
  const h = harness("claude");
  await h.submit("s", "hello");
  assert.deepEqual(h.writes, ["\x1b[200~hello\x1b[201~", "\r"]);
});

test("a notice to Claude repeats Enter while its turn does not start", async () => {
  const h = harness("claude");
  await h.submit("s", "hello", false, undefined, () => true);
  assert.deepEqual(h.writes.slice(0, 3), ["\x1b[200~hello\x1b[201~", "\r", "\r"]);
  assert.equal(h.times[2] - h.times[1], SUBMIT_RETRY_DELAYS_MS[0], "the second Enter after the first retry delay");
  const once = harness("claude");
  await once.submit("s", "hello", false, undefined);
  assert.equal(once.enters(), 1, "without keepRetrying Claude gets one Enter");
});

test("keepRetrying ends the further Enters as soon as it turns false, for Codex too", async () => {
  let checks = 0;
  const h = harness("codex");
  await h.submit("s", "hello", false, undefined, () => ++checks < 2);
  assert.equal(h.enters(), 2, "one retry, then the guard said stop");
  const stopped = harness("codex");
  await stopped.submit("s", "hello", false, undefined, () => false);
  assert.equal(stopped.enters(), 1);
});

test("Codex gets more Enters until its turn starts", async () => {
  const h = harness("codex", { startsAfter: 4000 });
  await h.submit("s", "hello");
  // 505 ms delay, Enter; after 2.5 s still idle → Enter; after 5 s more it works → stop.
  assert.equal(h.enters(), 2);
});

test("Codex stops retrying after the last attempt and when the user types", async () => {
  const never = harness("codex");
  await never.submit("s", "hello");
  assert.equal(never.enters(), 4);
  const typed = harness("codex", { typedAt: 1 });
  await typed.submit("s", "hello");
  assert.equal(typed.enters(), 1);
});

test("onEntered fires after the first Enter and before retries", async () => {
  const h = harness("codex");
  await h.submit("s", "hello", false, () => h.writes.push("entered"));
  assert.deepEqual(h.writes, ["\x1b[200~hello\x1b[201~", "\r", "entered", "\r", "\r", "\r"]);
  const empty = harness("codex");
  await empty.submit("s", "", false, () => empty.writes.push("entered"));
  assert.deepEqual(empty.writes, ["\r", "entered"]);
  let called = false;
  await h.submit("missing", "hello", false, () => { called = true; });
  assert.equal(called, false, "no session, no Enter");
});

test("an empty submit is a single Enter and a slash command is typed", async () => {
  const empty = harness("codex");
  await empty.submit("s", "");
  assert.deepEqual(empty.writes, ["\r"]);
  const typed = harness("claude");
  await typed.submit("s", "/compact", true);
  assert.deepEqual(typed.writes, ["/compact", "\r"]);
});

test("a slash command gets one Enter: it may open a picker, where another Enter would choose", async () => {
  for (const typed of [false, true]) {
    const h = harness("codex");
    await h.submit("s", "/model", typed);
    assert.equal(h.enters(), 1, typed ? "typed" : "pasted");
  }
});
