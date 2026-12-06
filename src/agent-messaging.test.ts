import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentMessaging } from "./agent-messaging.ts";
import { NOT_AGENT_TEXT, STOPPED_TEXT } from "./agent-messaging-rules.ts";
import { createSubmitter } from "./submit.ts";
import { emptyState, type Provider, type Session, type Status } from "./model.ts";
import type { AgentToolRequest } from "./ipc.ts";

const IMPLEMENTER = "11111111-1111-4111-8111-111111111111";
const REVIEWER = "22222222-2222-4222-8222-222222222222";

/**
 * Project p: agents a (Implementer, claude) and b (Reviewer, codex), classic claude session c.
 * Statuses default to "done"; set `status[id]` to change one. `over` replaces dependencies.
 */
function harness(over: Partial<Parameters<typeof createAgentMessaging>[0]> = {}) {
  const state = emptyState();
  state.projects.push({ id: "p", name: "P", path: "/p", agentProfiles: [
    { id: IMPLEMENTER, name: "Implementer", role: "Implementer: píše kód", rules: "Píš testy.", provider: "claude" },
    { id: REVIEWER, name: "Reviewer", role: "Reviewer: robí review", rules: "Kód nemeň.", provider: "codex" },
  ] });
  const session = (id: string, provider: Provider, title: string, agentProfileId?: string): Session =>
    ({ id, projectId: "p", provider, title, createdAt: 0, lastUsedAt: 0, ...(agentProfileId ? { agentProfileId } : {}) });
  state.sessions.push(session("a", "claude", "Implementer", IMPLEMENTER), session("b", "codex", "Reviewer", REVIEWER), session("c", "claude", "Classic"));
  const runtimes = new Map<string, { running: boolean; messagingTools?: boolean }>([
    ["a", { running: true, messagingTools: true }], ["b", { running: true, messagingTools: true }], ["c", { running: true }],
  ]);
  const submits: { id: string; text: string }[] = [];
  const writes: { id: string; data: string }[] = [];
  const timers: (() => void)[] = [];
  const status: Record<string, Status> = {};
  const announced: string[] = [];
  let clock = 1_000_000;
  const m = createAgentMessaging({
    getState: () => state, runtimes, statusOf: id => status[id] ?? "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {},
    announceFinished: id => { announced.push(id); },
    submit: async (id, text, _typed, onEntered) => { submits.push({ id, text }); onEntered?.(); },
    write: async (id, data) => { writes.push({ id, data }); },
    reply: async () => {},
    now: () => clock,
    timer: fn => { timers.push(fn); },
    ...over,
  });
  /** Moves the clock and runs the timers that were due by then. */
  const advance = (ms: number) => {
    clock += ms;
    for (const fn of timers.splice(0)) fn();
  };
  return { state, runtimes, m, submits, writes, advance, session, status, announced };
}

const req = (from: string, tool: AgentToolRequest["tool"], args: unknown = {}): AgentToolRequest => ({ requestId: "r", from, tool, args });
const send = (from: string, to: string, text = "Skontroluj zmeny v foo.ts") => req(from, "send_message", { to, text });

test("list_sessions shows only agents with profile, role and messages flag", async () => {
  const { m } = harness();
  const r = await m.request(req("a", "list_sessions"));
  assert.equal(r.ok, true);
  const v = JSON.parse(r.text);
  assert.deepEqual(v.sessions.map((s: { id: string }) => s.id), ["a", "b"]);
  assert.equal(v.sessions[1].role, "Reviewer: robí review");
  assert.equal(v.sessions[1].profile, "Reviewer");
  assert.equal(v.sessions[1].messages, true);
  assert.equal(v.sessions[0].you, true);
  assert.equal(v.sessions[1].you, undefined);
});

test("a session that is not an agent is refused", async () => {
  const { m, submits } = harness();
  for (const tool of ["list_sessions", "send_message", "read_messages", "instructions"] as const) {
    const r = await m.request(req("c", tool, { to: "a", text: "hi" }));
    assert.equal(r.ok, false, tool);
    assert.equal(r.text, NOT_AGENT_TEXT, tool);
  }
  const r = await m.request(send("a", "c"));
  assert.equal(r.ok, false, "a classic session cannot be addressed");
  assert.equal(submits.length, 0);
});

test("message to an agent without tools is refused", async () => {
  const { m, runtimes, submits } = harness();
  runtimes.get("b")!.messagingTools = false;
  const r = await m.request(send("a", "b"));
  assert.equal(r.ok, false);
  assert.match(r.text, /restart/);
  assert.equal(submits.length, 0);
  assert.equal(m.log("p").length, 0);
});

test("send types a notice and read_messages returns text with the reader's rules", async () => {
  const { m, submits } = harness();
  const r = await m.request(send("a", "b"));
  assert.equal(r.ok, true, r.text);
  assert.equal(submits.length, 1);
  assert.equal(submits[0].id, "b");
  assert.ok(submits[0].text.startsWith("[Project Desk] New message from agent \"Implementer\""), submits[0].text);
  assert.equal(submits[0].text.includes("foo.ts"), false, "the terminal gets only the notice");
  const read = await m.request(req("b", "read_messages"));
  assert.equal(read.ok, true);
  assert.match(read.text, /Skontroluj zmeny v foo\.ts/);
  assert.match(read.text, /role: Implementer: píše kód/);
  assert.match(read.text, /Reviewer: robí review/);
  assert.match(read.text, /Kód nemeň\./);
  assert.equal(m.log("p")[0].read, true);
});

test("a failed write removes the message and tells the sender", async () => {
  const { state, runtimes } = harness();
  const broken = createAgentMessaging({
    getState: () => state, runtimes, statusOf: () => "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    submit: async () => { throw new Error("pty gone"); },
    write: async () => {}, reply: async () => {}, now: () => 1_000_000, timer: () => {},
  });
  const r = await broken.request(send("a", "b"));
  assert.equal(r.ok, false);
  assert.match(r.text, /Could not deliver/);
  assert.equal(broken.log("p").length, 0);
  // A submit that ends without its first Enter (the session vanished) is a failed write too.
  const vanished = createAgentMessaging({
    getState: () => state, runtimes, statusOf: () => "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    submit: async () => {}, write: async () => {}, reply: async () => {}, now: () => 1_000_000, timer: () => {},
  });
  assert.equal((await vanished.request(send("a", "b"))).ok, false);
  assert.equal(vanished.log("p").length, 0);
});

test("the reply comes at the first Enter and the next notice waits for the retries", async () => {
  const { state, runtimes } = harness();
  let finish = () => {};
  let clock = 1_000_000;
  const submits: string[] = [];
  const m = createAgentMessaging({
    getState: () => state, runtimes, statusOf: () => "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    // Enter written, retries still pending: the promise settles only when `finish` runs.
    submit: (id, _text, _typed, onEntered) => new Promise<void>(resolve => { submits.push(id); onEntered?.(); finish = resolve; }),
    write: async () => {}, reply: async () => {}, now: () => clock, timer: () => {},
  });
  const r = await m.request(send("a", "b"));
  assert.equal(r.ok, true);
  assert.match(r.text, /Delivered/);
  clock += 6000;
  const second = await m.request(send("a", "b", "Ešte toto"));
  assert.match(second.text, /waits/, "no second notice while Enters for the first are still pressed");
  assert.deepEqual(submits, ["b"]);
  finish();
});

test("read_messages without new messages still returns own role and rules", async () => {
  const { m } = harness();
  const r = await m.request(req("b", "read_messages"));
  assert.equal(r.ok, true);
  assert.match(r.text, /No new messages/);
  assert.match(r.text, /Reviewer: robí review/);
  assert.match(r.text, /Kód nemeň\./);
});

test("instructions return the caller's rules", async () => {
  const { m } = harness();
  const r = await m.request(req("a", "instructions"));
  assert.equal(r.ok, true);
  assert.match(r.text, /You are the agent "Implementer"/);
  assert.match(r.text, /Implementer: píše kód/);
  assert.match(r.text, /Píš testy\./);
  assert.doesNotMatch(r.text, /Kód nemeň/);
});

test("after Stop messages are refused until the user types in the project", async () => {
  const { m, submits } = harness();
  m.stop("p");
  assert.equal(m.stopped("p"), true);
  const refused = await m.request(send("a", "b"));
  assert.equal(refused.ok, false);
  assert.equal(refused.text, STOPPED_TEXT);
  assert.equal(submits.length, 0);
  m.userInput("a");
  assert.equal(m.stopped("p"), false);
  const r = await m.request(send("a", "b"));
  assert.equal(r.ok, true, r.text);
  assert.equal(submits.length, 1);
});

test("Stop cancels undelivered messages and interrupts agents working on another agent's task", async () => {
  const { state, runtimes, writes } = harness();
  let status: Record<string, "done" | "working"> = {};
  let clock = 1_000_000;
  const broker = createAgentMessaging({
    getState: () => state, runtimes, statusOf: id => status[id] ?? "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    submit: async (_id, _text, _typed, onEntered) => { onEntered?.(); },
    write: async (id, data) => { writes.push({ id, data }); }, reply: async () => {}, now: () => clock, timer: () => {},
  });
  assert.equal((await broker.request(send("a", "b"))).ok, true);
  clock += 1000;
  status = { b: "working" };
  broker.turnStarted("b");
  // b works on a's task; a second message waits until it is free.
  assert.match((await broker.request(send("a", "b", "Ešte toto"))).text, /waits/);
  broker.stop("p");
  assert.deepEqual(writes, [{ id: "b", data: "\x1b" }]);
  assert.equal(broker.log("p")[1].cancelled, true);
  assert.equal(broker.busy("p"), false);
});

test("a notice waits while the user is typing", async () => {
  const { m, submits, advance } = harness();
  m.userInput("b");
  const r = await m.request(send("a", "b"));
  assert.equal(r.ok, true);
  assert.match(r.text, /waits/);
  assert.equal(submits.length, 0);
  advance(2000);
  assert.equal(submits.length, 0, "still within the typing pause");
  advance(4000);
  assert.deepEqual(submits.map(s => s.id), ["b"], "delivered once the user stopped typing");
});

test("held message to a session that is no longer an agent is cancelled", async () => {
  const { m, state, submits, advance } = harness();
  m.userInput("b");
  assert.match((await m.request(send("a", "b"))).text, /waits/);
  delete state.sessions.find(s => s.id === "b")!.agentProfileId;
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0);
  assert.equal(m.log("p")[0].cancelled, true);
  assert.equal(m.busy("p"), false);
});

test("two agents with the same name are addressed only by id", async () => {
  const { m, state, runtimes, session, submits } = harness();
  state.sessions.find(s => s.id === "b")!.title = "Implementer";
  state.sessions.push(session("d", "claude", "Implementer 2", IMPLEMENTER));
  runtimes.set("d", { running: true, messagingTools: true });
  const r = await m.request(send("d", "Implementer"));
  assert.equal(r.ok, false);
  assert.match(r.text, /use the id/);
  assert.equal((await m.request(send("d", "b"))).ok, true);
  assert.deepEqual(submits.map(s => s.id), ["b"]);
});

test("a finish of a task from another agent is quiet and a waiting sender's finish is held", async () => {
  const { state, runtimes } = harness();
  let status: Record<string, "done" | "working"> = {};
  let clock = 1_000_000;
  const timers: (() => void)[] = [];
  const announced: string[] = [];
  const m = createAgentMessaging({
    getState: () => state, runtimes, statusOf: id => status[id] ?? "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: id => announced.push(id),
    submit: async (_id, _text, _typed, onEntered) => { onEntered?.(); },
    write: async () => {}, reply: async () => {}, now: () => clock, timer: fn => { timers.push(fn); },
  });
  assert.equal((await m.request(send("a", "b"))).ok, true);
  clock += 2000;
  status = { b: "working" };
  m.turnStarted("b");
  assert.equal(m.quietFinish("a", "done"), true, "a waits for b's answer");
  clock += 60_000;
  status = {};
  assert.equal(m.quietFinish("b", "done"), true, "b did a's task");
  // b ended its turn without answering and nothing is pending: a's finish is announced.
  for (const fn of timers.splice(0)) fn();
  assert.deepEqual(announced, ["a"]);
  m.userInput("b");
  assert.equal(m.quietFinish("b", "done"), false, "a turn the user started is the user's");
});

test("a turn that the submitter's last Enter starts still belongs to the notice", async () => {
  const { state, runtimes } = harness();
  let clock = 1_000_000;
  let status: "done" | "working" = "done";
  const statusOf = (id: string) => (id === "b" ? status : "done");
  const enters: number[] = [];
  // The app's submitter: Codex does not start its turn, so it presses Enter three more times.
  const realSubmit = createSubmitter({
    session: id => state.sessions.find(s => s.id === id), statusOf, running: () => true, typedAt: () => 0, observable: () => true,
    write: async (_id, data) => { if (data === "\r") enters.push(clock); },
    sleep: async ms => { clock += ms; },
    now: () => clock,
  });
  let submitted: Promise<void> = Promise.resolve();
  const m = createAgentMessaging({
    getState: () => state, runtimes, statusOf,
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    submit: (id, text, typed, onEntered) => (submitted = realSubmit(id, text, typed, onEntered)),
    write: async () => {}, reply: async () => {}, now: () => clock, timer: () => {},
  });
  assert.equal((await m.request(send("a", "b"))).ok, true);
  await submitted;
  // The broker sees the submitter finish right after its last Enter.
  await new Promise(r => setImmediate(r));
  assert.equal(enters.length, 4);
  assert.equal(enters[3] - enters[0], 17_500, "the last Enter is past the 15 s grace from the first");
  // Only then does Codex report the turn that last Enter started.
  clock += 500;
  status = "working";
  m.turnStarted("b");
  status = "done";
  assert.equal(m.quietFinish("b", "done"), true);
});

/** a asks b, b works on it and a's finish is held; then b sends its final answer to a. */
async function answeredWhileHeld() {
  const h = harness();
  const { m, status, advance } = h;
  assert.equal((await m.request(send("a", "b"))).ok, true);
  const request = m.log("p")[0];
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  assert.equal(m.quietFinish("a", "done"), true, "a waits for b's answer");
  advance(30_000);
  const final = await m.request(req("b", "send_message", { reply_to: request.id, text: "Status: done\nResult: ok\nEvidence: none", expects_reply: false }));
  assert.match(final.text, /Delivered/, final.text);
  return h;
}

test("a waiting sender's finish stays held until the turn its answer starts", async () => {
  const { m, status, announced, advance } = await answeredWhileHeld();
  // b's own finish flushes (so does the 2-second timer) before a reports the turn the answer started.
  delete status.b;
  m.statusChanged();
  advance(2000);
  assert.deepEqual(announced, [], "no finish while a is about to continue with the answer");
  status.a = "working";
  m.turnStarted("a");
  delete status.a;
  assert.equal(m.quietFinish("a", "done"), false, "the user hears once, when a really finishes");
  advance(20_000);
  assert.deepEqual(announced, []);
});

test("a held finish is announced when the answer starts no turn", async () => {
  const { m, status, announced, advance } = await answeredWhileHeld();
  delete status.b;
  m.statusChanged();
  advance(2000);
  assert.deepEqual(announced, []);
  advance(15_000);
  assert.deepEqual(announced, ["a"]);
});

test("a finish while its answer waits to be typed is held", async () => {
  const { m, status, announced, submits, advance } = harness();
  assert.equal((await m.request(send("a", "b"))).ok, true);
  const request = m.log("p")[0];
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  // The answer comes while a still works on its own turn, so its notice waits.
  status.a = "working";
  const final = await m.request(req("b", "send_message", { reply_to: request.id, text: "Status: done\nResult: ok\nEvidence: none", expects_reply: false }));
  assert.match(final.text, /waits/, final.text);
  status.a = "done";
  delete status.b;
  assert.equal(m.quietFinish("a", "done"), true, "the answer's notice is still to come");
  m.statusChanged();
  assert.deepEqual(submits.map(s => s.id), ["b", "a"]);
  advance(2000);
  assert.deepEqual(announced, []);
});

test("a held finish is announced when its answer waits for the user's half-written prompt", async () => {
  const { m, status, announced, advance } = harness();
  assert.equal((await m.request(send("a", "b"))).ok, true);
  const request = m.log("p")[0];
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  assert.equal(m.quietFinish("a", "done"), true);
  // The user starts a prompt in a and leaves it; the answer must not submit it, so it waits for them.
  m.userInput("a");
  advance(30_000);
  const final = await m.request(req("b", "send_message", { reply_to: request.id, text: "Status: done\nResult: ok\nEvidence: none", expects_reply: false }));
  assert.match(final.text, /user is typing/, final.text);
  delete status.b;
  m.statusChanged();
  assert.deepEqual(announced, ["a"], "the user hears that a is done and finds the answer waiting");
});

test("a finish while only a new request waits to be typed still notifies", async () => {
  const { m, status } = harness();
  status.a = "working";
  assert.match((await m.request(send("b", "a"))).text, /waits/);
  status.a = "done";
  assert.equal(m.quietFinish("a", "done"), false, "the turn that request starts is not a's task");
});

test("an agent whose CLI exited is not running: nothing is typed into its shell", async () => {
  const { m, status, submits, advance } = harness();
  status.a = "agent-exited";
  const refused = await m.request(send("b", "a"));
  assert.equal(refused.ok, false);
  assert.match(refused.text, /not running/);
  assert.equal(submits.length, 0);
  assert.equal(m.log("p").length, 0);
  const listed = JSON.parse((await m.request(req("b", "list_sessions"))).text) as { sessions: { id: string; running: boolean }[] };
  assert.equal(listed.sessions.find(s => s.id === "a")?.running, false);
  assert.equal(listed.sessions.find(s => s.id === "b")?.running, true);
  // A notice held while the agent worked is not typed once only its shell is left.
  status.a = "working";
  assert.match((await m.request(send("b", "a"))).text, /waits/);
  status.a = "agent-exited";
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0);
  // The exited agent cannot answer, so its sender's finish is not held.
  assert.equal(m.quietFinish("b", "done"), false);
});

test("a failed notice removes only its own message, also after the log was trimmed", async () => {
  let failFirst = () => {};
  let first = true;
  const { m, advance } = harness({
    submit: async (_id, _text, _typed, onEntered) => {
      // The first notice ends without an Enter (a failed write); the others go through.
      if (first) { first = false; await new Promise<void>(resolve => { failFirst = resolve; }); return; }
      onEntered?.();
    },
  });
  const sending = m.request(send("a", "b", "first"));
  // While it is being typed, 300 more messages (held: b is busy) push it out of the log.
  for (let i = 0; i < 300; i++) {
    if (i % 9 === 0) m.userInput("c");
    if (i % 29 === 0) advance(10 * 60_000 + 1);
    const r = await m.request(send("a", "b", `msg ${i}`));
    assert.equal(r.ok, true, r.text);
  }
  failFirst();
  assert.equal((await sending).ok, false);
  const log = m.log("p");
  assert.equal(log.length, 300);
  assert.equal(log[log.length - 1].text, "msg 299", "the newest message stays");
});
