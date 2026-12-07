import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentMessaging } from "./agent-messaging.ts";
import { instructionsText, NOT_AGENT_TEXT, rulesNotice, rulesNoticeNeeded, STOP_NOTE, STOPPED_TEXT, TYPING_QUIET_MS } from "./agent-messaging-rules.ts";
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

test("message and rules notices ask the submitter to repeat a lost Enter until Stop", async () => {
  const retries: { id: string; keepRetrying?: () => boolean }[] = [];
  const { m, state } = harness({
    submit: async (id, _text, _typed, onEntered, keepRetrying) => { retries.push({ id, keepRetrying }); onEntered?.(); },
  });
  assert.equal((await m.request(send("a", "b"))).ok, true);
  setRules(state, IMPLEMENTER, 4000);
  m.sessionStarted("a");
  m.statusChanged();
  assert.deepEqual(retries.map(r => [r.id, r.keepRetrying?.()]), [["b", true], ["a", true]]);
  m.stop("p");
  assert.deepEqual(retries.map(r => r.keepRetrying?.()), [false, false], "the brake ends the Enters of notices begun before it");
});

test("Stop during a notice's retries presses no further Enter", async () => {
  const { state, runtimes } = harness();
  let clock = 1_000_000;
  let sleeps = 0;
  const enters: string[] = [];
  let submitted: Promise<void> = Promise.resolve();
  // The app's submitter: Codex never starts its turn, so it would press Enter three more times.
  const realSubmit = createSubmitter({
    session: id => state.sessions.find(s => s.id === id), statusOf: () => "done", running: () => true, typedAt: () => 0, observable: () => true,
    write: async (id, data) => { if (data === "\r") enters.push(id); },
    // The user presses Stop during the first retry wait.
    sleep: async ms => { clock += ms; if (++sleeps === 2) m.stop("p"); },
    now: () => clock,
  });
  const m = createAgentMessaging({
    getState: () => state, runtimes, statusOf: () => "done",
    modal: () => {}, select: () => {}, save: () => {}, renderSidebar: () => {}, toast: () => {}, announceFinished: () => {},
    submit: (id, text, typed, onEntered, keepRetrying) => (submitted = realSubmit(id, text, typed, onEntered, keepRetrying)),
    write: async () => {}, reply: async () => {}, now: () => clock, timer: () => {},
  });
  assert.equal((await m.request(send("a", "b"))).ok, true);
  await submitted;
  assert.deepEqual(enters, ["b"], "only the first Enter");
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
  assert.ok(refused.text.endsWith(`\n\n${STOPPED_TEXT}`), refused.text);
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

test("after Stop the sender learns its message was cancelled", async () => {
  const { m } = harness();
  m.userInput("b");
  assert.match((await m.request(send("a", "b"))).text, /waits/);
  const id = m.log("p")[0].id;
  m.stop("p");
  const told = await m.request(req("a", "read_messages"));
  assert.equal(told.ok, true);
  assert.ok(told.text.startsWith(`${STOP_NOTE}\n`), told.text);
  assert.match(told.text, new RegExp(`Message ${id} to "Reviewer" was cancelled before it was read\\.`));
  assert.match(told.text, /If the user asks you to send something again, send it\.\n\nNo new messages/);
  const again = await m.request(req("a", "read_messages"));
  assert.equal(again.text.includes(STOP_NOTE), false, "told once");
  assert.equal(again.text.includes(id), false);
});

test("after Stop the note comes before a failed result too, but never into the instructions", async () => {
  const { m, state } = harness();
  m.stop("p");
  // The MCP server asks for them at the agent's start: they become its instructions, which Claude cuts past a length.
  const instructions = await m.request(req("b", "instructions"));
  assert.equal(instructions.text, instructionsOf(state, "b"));
  // b had no messages; it is an agent of the stopped project all the same, and hears it with its first tool call.
  const refused = await m.request(send("b", "a"));
  assert.equal(refused.ok, false);
  assert.equal(refused.text, `${STOP_NOTE}\nIf the user asks you to send something again, send it.\n\n${STOPPED_TEXT}`);
  assert.equal((await m.request(send("b", "a"))).text, STOPPED_TEXT);
});

test("an agent that lost its profile after Stop hears nothing of it later", async () => {
  const { m, state } = harness();
  m.stop("p");
  const b = state.sessions.find(s => s.id === "b")!;
  delete b.agentProfileId;
  m.statusChanged();
  b.agentProfileId = REVIEWER;
  const r = await m.request(req("b", "read_messages"));
  assert.equal(r.text.includes(STOP_NOTE), false, r.text);
  assert.ok((await m.request(req("a", "read_messages"))).text.startsWith(STOP_NOTE), "a stayed an agent: it is told");
});

test("list_sessions keeps valid JSON with the note", async () => {
  const { m } = harness();
  m.stop("p");
  const r = await m.request(req("a", "list_sessions"));
  const v = JSON.parse(r.text) as { notice?: string; sessions: unknown[] };
  assert.ok(v.notice?.includes(STOP_NOTE), r.text);
  assert.equal(v.sessions.length, 2);
  assert.equal((JSON.parse((await m.request(req("a", "list_sessions"))).text) as { notice?: string }).notice, undefined);
});

test("a message cancelled because the target is no longer an agent is reported to its sender", async () => {
  const { m, state } = harness();
  m.userInput("b");
  assert.match((await m.request(send("a", "b"))).text, /waits/);
  const id = m.log("p")[0].id;
  delete state.sessions.find(s => s.id === "b")!.agentProfileId;
  m.statusChanged();
  const r = await m.request(req("a", "read_messages"));
  assert.match(r.text, new RegExp(`Message ${id} to "Reviewer" was cancelled before it was read\\.`));
  assert.equal(r.text.includes(STOP_NOTE), false, "nobody stopped the agents");
});

test("the send acknowledgement says Stop cancels it", async () => {
  const { m } = harness();
  const ending = " If the user stops the agents before it is read, it is cancelled.";
  const delivered = await m.request(send("a", "b"));
  assert.match(delivered.text, /Delivered/);
  assert.ok(delivered.text.endsWith(ending), delivered.text);
  m.userInput("b");
  const held = await m.request(send("a", "b", "Ešte toto"));
  assert.match(held.text, /waits/);
  assert.ok(held.text.endsWith(ending), held.text);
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

/** Desk sees the Codex agent's turns start (a known conversation), so typing in it is a draft. */
const trackCodex = (state: ReturnType<typeof harness>["state"]) => {
  state.sessions.find(s => s.id === "b")!.agentSessionId = "33333333-3333-4333-8333-333333333333";
};

test("a held notice goes once the user deletes the draft", async () => {
  const { m, state, submits, advance } = harness();
  trackCodex(state);
  m.terminalInput("b", "hi");
  assert.match((await m.request(send("a", "b"))).text, /user is typing/);
  advance(TYPING_QUIET_MS + 1000);
  assert.equal(submits.length, 0, "held for the half-written prompt");
  m.terminalInput("b", "\x7f\x7f");
  advance(TYPING_QUIET_MS - 1000);
  assert.equal(submits.length, 0, "deleting is typing: the quiet period applies");
  advance(1001);
  m.statusChanged();
  assert.deepEqual(submits.map(s => s.id), ["b"]);
});

test("a draft edited with arrows keeps the notice held", async () => {
  const { m, state, submits, advance } = harness();
  trackCodex(state);
  m.terminalInput("b", "hi");
  assert.match((await m.request(send("a", "b"))).text, /user is typing/);
  m.terminalInput("b", "\x1b[D");
  m.terminalInput("b", "\x7f\x7f");
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0, "Backspace after a cursor move may have deleted nothing");
  m.terminalInput("b", "\x03");
  advance(TYPING_QUIET_MS + 1);
  assert.deepEqual(submits.map(s => s.id), ["b"], "Ctrl+C cleared the input");
});

test("an Enter that accepts a completion during needs-you makes the draft unknown", async () => {
  const { m, state, status, submits, advance } = harness();
  trackCodex(state);
  status.b = "needs-you";
  assert.match((await m.request(send("a", "b"))).text, /approval/);
  // "fix @mod" + Enter may become "fix @src/model.ts ": longer than counted.
  m.terminalInput("b", "fix");
  m.terminalInput("b", "\r");
  status.b = "done";
  m.terminalInput("b", "\x7f\x7f\x7f");
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0, "Backspace may not have deleted it all");
  assert.equal(m.activity("b")?.kind, "held");
});

test("text typed while Claude runs an approved tool counts; Backspace and Ctrl+C there do not lower it", async () => {
  const { m, state, status, submits, advance } = harness();
  trackCodex(state);
  // Claude stays needs-you until the approved tool finishes, and its prompt takes a follow-up meanwhile.
  status.b = "needs-you";
  assert.match((await m.request(send("a", "b"))).text, /approval/);
  m.terminalInput("b", "abc");
  m.terminalInput("b", "\x7f\x7f\x7f");
  m.terminalInput("b", "\x03");
  status.b = "working";
  m.statusChanged();
  status.b = "done";
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0, "the follow-up may still be in the prompt");
  assert.equal(m.activity("b")?.kind, "held");
  // Outside needs-you Backspace counts down as before.
  m.terminalInput("b", "\x7f\x7f\x7f");
  advance(TYPING_QUIET_MS + 1);
  assert.deepEqual(submits.map(s => s.id), ["b"]);
});

test("Enter in a dialog over the draft keeps the notice held; an answer key's count goes with idle Ctrl+C", async () => {
  const { m, state, status, submits, advance } = harness();
  trackCodex(state);
  m.terminalInput("b", "hi");
  assert.match((await m.request(send("a", "b"))).text, /user is typing/);
  // The agent asks for approval; the user answers with "y" and Enter. The draft is still under the dialog.
  status.b = "needs-you";
  m.terminalInput("b", "y");
  m.terminalInput("b", "\r");
  status.b = "working";
  m.statusChanged();
  status.b = "done";
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0);
  assert.equal(m.activity("b")?.kind, "held");
  // A key that answers a dialog over an empty prompt leaves a small count (safe: it holds longer);
  // Ctrl+C on the idle agent clears it.
  const empty = harness();
  trackCodex(empty.state);
  empty.status.b = "needs-you";
  empty.m.terminalInput("b", "1");
  empty.status.b = "done";
  empty.advance(TYPING_QUIET_MS + 1);
  assert.match((await empty.m.request(send("a", "b"))).text, /user is typing/);
  empty.m.terminalInput("b", "\x03");
  empty.advance(TYPING_QUIET_MS + 1);
  assert.deepEqual(empty.submits.map(s => s.id), ["b"]);
});

test("Enter that leaves the text in the input keeps the notice held until the turn starts", async () => {
  const { m, state, status, submits, advance } = harness();
  trackCodex(state);
  m.terminalInput("b", "x\\");
  assert.match((await m.request(send("a", "b"))).text, /user is typing/);
  // Backslash Enter: a newline in Claude Code, nothing is sent.
  m.terminalInput("b", "\r");
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0, "the text may still be in the input");
  // A real send starts a turn; the notice goes once the agent is free again.
  status.b = "working";
  m.turnStarted("b");
  status.b = "done";
  m.statusChanged();
  assert.deepEqual(submits.map(s => s.id), ["b"]);
});

test("Ctrl+C while the agent works keeps the notice held; on an idle agent it releases it", async () => {
  const { m, state, status, submits, advance } = harness();
  trackCodex(state);
  status.b = "working";
  m.terminalInput("b", "hi");
  assert.match((await m.request(send("a", "b"))).text, /working/);
  // It may only interrupt the turn and leave the text in the input.
  m.terminalInput("b", "\x03");
  status.b = "done";
  advance(TYPING_QUIET_MS + 1);
  m.statusChanged();
  assert.equal(submits.length, 0);
  assert.equal(m.activity("b")?.kind, "held");
  // On the idle agent Ctrl+C clears the input.
  m.terminalInput("b", "\x03");
  advance(TYPING_QUIET_MS + 1);
  assert.deepEqual(submits.map(s => s.id), ["b"]);
});

test("a restarted agent has an empty prompt: its old draft holds nothing", async () => {
  const { m, state, advance } = harness();
  trackCodex(state);
  m.terminalInput("b", "hi");
  advance(TYPING_QUIET_MS + 1);
  m.sessionStarted("b");
  assert.match((await m.request(send("a", "b"))).text, /Delivered/);
});

test("a template or phone prompt that holds a pending notice redraws the row", async () => {
  let renders = 0;
  const { m, state, status } = harness({ renderSidebar: () => { renders++; } });
  trackCodex(state);
  status.b = "working";
  assert.match((await m.request(send("a", "b"))).text, /working/);
  const drawn = renders;
  m.userInput("b");
  assert.equal(renders, drawn + 1);
  assert.equal(m.activity("b")?.kind, "held");
  m.userInput("b");
  assert.equal(renders, drawn + 1, "already held");
});

test("the target row says the message waits for the user's text", async () => {
  let renders = 0;
  const { m, state } = harness({ renderSidebar: () => { renders++; } });
  trackCodex(state);
  m.terminalInput("b", "hi");
  assert.equal(m.activity("b"), undefined, "no message, nothing to say");
  assert.match((await m.request(send("a", "b"))).text, /user is typing/);
  const row = m.activity("b");
  assert.equal(row?.kind, "held");
  assert.match(row?.hint ?? "", /Implementer/, "names the sender");
  assert.match(row?.hint ?? "", /Ctrl\+C while the agent is idle/, "says how to clear a prompt that looks empty");
  const drawn = renders;
  m.terminalInput("b", "\x7f");
  assert.equal(renders, drawn, "part of the draft is left");
  m.terminalInput("b", "\x7f");
  assert.equal(renders, drawn + 1, "the row is drawn again once the draft is gone");
  assert.notEqual(m.activity("b")?.kind, "held");
});

test("terminal replies are not typing; text typed into the terminal lifts Stop", () => {
  const { m } = harness();
  m.stop("p");
  m.terminalInput("a", "\x1b[I");
  m.terminalInput("a", "\x1b[<0;10;5M");
  assert.equal(m.stopped("p"), true);
  m.terminalInput("a", "x");
  assert.equal(m.stopped("p"), false);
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
    submit: (id, text, typed, onEntered, keepRetrying) => (submitted = realSubmit(id, text, typed, onEntered, keepRetrying)),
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

test("a session that is not running cannot use the tools as that agent", async () => {
  const { m, status, runtimes, submits } = harness();
  // Its CLI exited (Claude /exit): a process that read its key cannot speak for it.
  status.a = "agent-exited";
  for (const tool of ["list_sessions", "read_messages", "instructions"] as const) {
    const r = await m.request(req("a", tool));
    assert.equal(r.ok, false, tool);
    assert.match(r.text, /not running/, tool);
  }
  assert.equal((await m.request(send("a", "b"))).ok, false);
  assert.equal(submits.length, 0);
  assert.equal(m.log("p").length, 0);
  // Its terminal ended.
  status.a = "done";
  runtimes.get("a")!.running = false;
  assert.equal((await m.request(req("a", "list_sessions"))).ok, false);
  runtimes.get("a")!.running = true;
  assert.equal((await m.request(req("a", "list_sessions"))).ok, true);
});

/** Gives the profile rules of `length` characters (the editor allows up to 4000). */
function setRules(state: ReturnType<typeof harness>["state"], profileId: string, length: number) {
  state.projects[0].agentProfiles!.find(x => x.id === profileId)!.rules = "Pravidlo.".repeat(length).slice(0, length);
}
const instructionsOf = (state: ReturnType<typeof harness>["state"], id: string) => {
  const s = state.sessions.find(x => x.id === id)!;
  const profile = state.projects[0].agentProfiles!.find(x => x.id === s.agentProfileId)!;
  return instructionsText({ title: s.title, role: profile.role, rules: profile.rules });
};
/** Lets a typed notice settle (the submitter's promise). */
const tick = () => new Promise(resolve => setImmediate(resolve));

test("rules notice is typed once per start for providers that cut instructions short", async () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  status.a = "starting";
  m.sessionStarted("a");
  m.statusChanged();
  assert.equal(submits.length, 0, "it waits while the agent starts");
  status.a = "idle";
  m.statusChanged();
  assert.deepEqual(submits, [{ id: "a", text: rulesNotice("Implementer") }]);
  await tick();
  m.statusChanged();
  advance(10_000);
  m.statusChanged();
  assert.equal(submits.length, 1, "one notice per start");
  // Restarted in this app run with the same rules: its conversation already has them.
  m.sessionStarted("a");
  advance(10_000);
  assert.equal(submits.length, 1);
});

test("rules notice after a rules change waits until the agent is free", async () => {
  const { m, state, status, submits, advance } = harness();
  status.a = "working";
  setRules(state, IMPLEMENTER, 4000);
  m.rulesChanged(IMPLEMENTER);
  advance(10_000);
  assert.equal(submits.length, 0, "not typed into a working agent");
  status.a = "done";
  m.statusChanged();
  assert.deepEqual(submits, [{ id: "a", text: rulesNotice("Implementer") }]);
  await tick();
  // Saved again unchanged: the agent has these rules.
  m.rulesChanged(IMPLEMENTER);
  advance(10_000);
  assert.equal(submits.length, 1);
  // Changed again: one more notice.
  setRules(state, IMPLEMENTER, 3999);
  m.rulesChanged(IMPLEMENTER);
  advance(10_000);
  assert.equal(submits.length, 2);
});

test("short rules and instructions a Codex agent keeps get no rules notice", () => {
  const { m, state, submits, advance } = harness();
  m.sessionStarted("a");
  m.rulesChanged(IMPLEMENTER);
  // About 5,000 characters: Claude Code would cut them, Codex keeps them.
  setRules(state, REVIEWER, 4000);
  const codex = instructionsOf(state, "b");
  assert.ok(codex.length > 4800 && rulesNoticeNeeded("claude", codex) && !rulesNoticeNeeded("codex", codex), String(codex.length));
  m.sessionStarted("b");
  m.rulesChanged(REVIEWER);
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0);
});

test("the rules notice never goes to a session that is not a running agent with tools", () => {
  const { m, state, runtimes, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  // A classic session.
  m.sessionStarted("c");
  // An agent without the messaging tools could not read its rules with them.
  runtimes.get("a")!.messagingTools = false;
  m.sessionStarted("a");
  advance(10_000);
  assert.equal(submits.length, 0);
  // An agent whose CLI exited: only its shell is left.
  runtimes.get("a")!.messagingTools = true;
  status.a = "agent-exited";
  m.sessionStarted("a");
  m.rulesChanged(IMPLEMENTER);
  advance(10_000);
  assert.equal(submits.length, 0);
  // The profile is removed while the notice waits.
  status.a = "working";
  m.sessionStarted("a");
  delete state.sessions.find(s => s.id === "a")!.agentProfileId;
  status.a = "done";
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0);
});

test("the turn the rules notice starts is the agent's own setup", async () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  m.sessionStarted("a");
  m.statusChanged();
  assert.equal(submits.length, 1);
  assert.equal(m.busy("p"), false, "typing it is no exchange between agents");
  await tick();
  advance(1000);
  status.a = "working";
  m.turnStarted("a");
  assert.equal(m.busy("p"), false, "no Stop agents for reading the rules");
  assert.equal(m.activity("a"), undefined);
  status.a = "done";
  assert.equal(m.quietFinish("a", "done"), true, "its finish does not notify");
  m.userInput("a");
  advance(6000);
  status.a = "working";
  m.turnStarted("a");
  status.a = "done";
  assert.equal(m.quietFinish("a", "done"), false, "a turn the user started is the user's");
});

test("a prompt the user sends into a rules turn makes its finish the user's", async () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  m.sessionStarted("a");
  m.statusChanged();
  assert.equal(submits.length, 1);
  await tick();
  advance(1000);
  status.a = "working";
  m.turnStarted("a");
  // A template or a phone prompt the agent takes into the running turn: no new turn start.
  m.userInput("a");
  status.a = "done";
  assert.equal(m.quietFinish("a", "done"), false, "the user hears that their task is done");
});

test("a rules turn in the middle of an exchange leaves it as it was", async () => {
  const { m, state, status, submits, announced, advance } = harness();
  // b (Codex) does a's task and asks a question back; long enough rules that Codex cuts too.
  setRules(state, REVIEWER, 4500);
  assert.equal((await m.request(send("a", "b"))).ok, true);
  const request = m.log("p")[0];
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  const question = await m.request(req("b", "send_message", { reply_to: request.id, text: "Ktorý súbor?", expects_reply: true }));
  assert.match(question.text, /Delivered/, question.text);
  status.b = "done";
  assert.equal(m.quietFinish("b", "done"), true);
  // The user saves b's profile: b reads its rules before a answers.
  m.rulesChanged(REVIEWER);
  assert.equal(submits[submits.length - 1].text, rulesNotice("Reviewer"));
  await tick();
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  status.b = "done";
  assert.equal(m.quietFinish("b", "done"), true);
  advance(6000);
  const answer = await m.request(req("a", "send_message", { reply_to: m.log("p")[1].id, text: "foo.ts", expects_reply: false }));
  assert.match(answer.text, /Delivered/, answer.text);
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  status.b = "done";
  assert.equal(m.quietFinish("b", "done"), true, "the answer continues a's task, not the user's");
  assert.deepEqual(announced, []);
});

test("a rules turn while the agent waits for an answer keeps its finish held", async () => {
  const { m, state, status, submits, announced, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  assert.equal((await m.request(send("a", "b"))).ok, true);
  advance(1000);
  status.b = "working";
  m.turnStarted("b");
  assert.equal(m.quietFinish("a", "done"), true, "a waits for b's answer");
  m.rulesChanged(IMPLEMENTER);
  assert.equal(submits[submits.length - 1].text, rulesNotice("Implementer"));
  await tick();
  advance(1000);
  status.a = "working";
  m.turnStarted("a");
  status.a = "done";
  assert.equal(m.quietFinish("a", "done"), true, "still held while b works");
  // b ends without answering: a's held finish is announced.
  delete status.b;
  m.statusChanged();
  advance(2000);
  assert.deepEqual(announced, ["a"]);
});

test("read_messages gives the agent its rules, so a waiting rules notice is dropped", async () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  status.a = "working";
  m.sessionStarted("a");
  const read = await m.request(req("a", "read_messages"));
  assert.match(read.text, /Pravidlo\./);
  status.a = "done";
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0);
});

test("a message notice goes before the rules notice; its read_messages brings the rules", async () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  status.a = "starting";
  m.sessionStarted("a");
  assert.match((await m.request(send("b", "a"))).text, /waits/);
  status.a = "idle";
  m.statusChanged();
  assert.deepEqual(submits.map(s => s.text), ["[Project Desk] New message from agent \"Reviewer\" (codex). Read it with the Project Desk read_messages tool."]);
  await m.request(req("a", "read_messages"));
  await tick();
  advance(10_000);
  assert.equal(submits.length, 1);
});

test("Stop cancels a waiting rules notice; a start after it still gets one", () => {
  const { m, state, status, submits, advance } = harness();
  setRules(state, IMPLEMENTER, 4000);
  status.a = "working";
  m.rulesChanged(IMPLEMENTER);
  m.stop("p");
  status.a = "done";
  m.statusChanged();
  advance(10_000);
  assert.equal(submits.length, 0, "nothing typed into the stopped project's agents");
  // The user restarts the agent: the notice is the app's own, not a message between agents.
  m.sessionStarted("a");
  m.statusChanged();
  assert.deepEqual(submits.map(s => s.text), [rulesNotice("Implementer")]);
  assert.equal(m.stopped("p"), true);
});

test("a failed rules notice is not counted as delivered", async () => {
  let fail = true;
  let attempts = 0;
  const typed: string[] = [];
  const { m, state, advance } = harness({
    submit: async (id, _text, _typed, onEntered) => { attempts++; if (fail) return; typed.push(id); onEntered?.(); },
  });
  setRules(state, IMPLEMENTER, 4000);
  m.sessionStarted("a");
  m.statusChanged();
  assert.equal(attempts, 1);
  await tick();
  fail = false;
  advance(10_000);
  assert.equal(attempts, 1, "not retried in this start");
  m.sessionStarted("a");
  m.statusChanged();
  assert.deepEqual(typed, ["a"], "the next start tries again");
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
