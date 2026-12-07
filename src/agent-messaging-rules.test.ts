import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentDrivenAfterTurnStart, agentRulesText, answerStatus, awaitingReply, cancelNote, checkReply, continuesOwnTask, endsChain, formatInbox, holdReason,
  instructionsText, INSTRUCTIONS_SAFE, MAX_REPLIES, messageNotice, newMessageId, NO_TOOLS_TEXT, NOT_AGENT_TEXT, parseSendArgs, resolveTarget,
  rulesNotice, rulesNoticeNeeded, rulesRoom, STOP_NOTE, STOPPED_TEXT, type AgentInfo, type AgentMessage,
} from "./agent-messaging-rules.ts";
import type { Session } from "./model.ts";

const session = (id: string, title: string, provider: Session["provider"] = "claude") =>
  ({ id, title, provider, projectId: "p" }) as Session;
const msg = (over: Partial<AgentMessage>): AgentMessage =>
  ({ id: "m1", projectId: "p", fromId: "a", toId: "b", text: "x", at: 0, expectsReply: true, ...over });

test("send arguments need text and a target or reply_to", () => {
  assert.equal(parseSendArgs({ to: "b" }), "Empty message.");
  assert.match(parseSendArgs({ text: "hi" }) as string, /Missing `to`/);
  assert.deepEqual(parseSendArgs({ text: " hi ", reply_to: "m1" }), { to: "", text: "hi", replyTo: "m1" });
  assert.deepEqual(parseSendArgs({ to: "b", text: "hi", expects_reply: false }), { to: "b", text: "hi", expectsReply: false });
  assert.match(parseSendArgs({ to: "b", text: "x".repeat(8001) }) as string, /longer than/);
});

test("targets resolve by id, id prefix or unique name", () => {
  const peers = [session("aaaa1111", "Implementer"), session("bbbb2222", "Reviewer", "codex")];
  assert.equal((resolveTarget(peers, "bbbb") as Session).title, "Reviewer");
  assert.equal((resolveTarget(peers, "reviewer") as Session).id, "bbbb2222");
  assert.match(resolveTarget(peers, "nobody") as string, /No session/);
});

test("answers go only to requests sent to you, at most twice", () => {
  const log = [msg({ id: "req" }), msg({ id: "info", expectsReply: false }), msg({ id: "other", toId: "c" })];
  assert.equal((checkReply(log, "b", "req") as AgentMessage).id, "req");
  assert.match(checkReply(log, "b", "nope") as string, /No message/);
  assert.match(checkReply(log, "b", "other") as string, /not sent to you/);
  assert.match(checkReply(log, "b", "info") as string, /wants no answer/);
  for (let i = 0; i < MAX_REPLIES; i++) log.push(msg({ id: `r${i}`, fromId: "b", toId: "a", replyTo: "req" }));
  assert.match(checkReply(log, "b", "req") as string, /already answered/);
});

test("a final answer closes the request", () => {
  const log = [msg({ id: "req" }), msg({ id: "fin", fromId: "b", toId: "a", replyTo: "req", expectsReply: false })];
  assert.match(checkReply(log, "b", "req") as string, /final answer/);
});

test("only a final answer ends a chain", () => {
  assert.equal(endsChain({ replyTo: "m1", expectsReply: false }), true);
  assert.equal(endsChain({ replyTo: "m1", expectsReply: true }), false);
  assert.equal(endsChain({ replyTo: undefined, expectsReply: false }), false);
});

const own = { title: "Reviewer", role: "Reviewer: reviews changes", rules: "Never edit code.\nRun the tests." };
const info = (id: string, title: string, role?: string): AgentInfo => ({ id, title, provider: "claude", ...(role ? { role } : {}) });

test("the inbox tells how to answer each kind of message", () => {
  const sender = (id: string) => (id === "a" ? info("a", "Implementer") : undefined);
  const out = formatInbox([
    msg({ id: "req1" }),
    msg({ id: "inf1", expectsReply: false }),
    msg({ id: "ans1", replyTo: "q0", expectsReply: false }),
  ], sender, own);
  assert.match(out, /Message req1 from "Implementer" \(claude, session a\)/);
  assert.match(out, /reply_to "req1", expects_reply false\. Answer in three lines: Status: done \| partial \| blocked/);
  assert.match(out, /Information only/);
  assert.match(out, /It answers your message q0[\s\S]*Send no acknowledgement/);
  assert.match(out, /Never hand a task back/);
});

test("message ids are short and unique in the log", () => {
  const id = newMessageId([]);
  assert.match(id, /^[0-9a-f]{8}$/);
});

test("a notice waits while the target works, waits for approval or the user is typing in it", () => {
  const quiet = { typedAgoMs: Infinity, draft: false, deliveredAgoMs: Infinity };
  assert.equal(holdReason("idle", quiet), undefined);
  assert.equal(holdReason("done", quiet), undefined);
  assert.equal(holdReason("background-task", quiet), undefined);
  assert.equal(holdReason("working", quiet), "busy");
  assert.equal(holdReason("needs-you", quiet), "approval");
  assert.equal(holdReason("starting", quiet), "starting");
  assert.equal(holdReason("idle", { ...quiet, deliveredAgoMs: 1000 }), "busy");
  assert.equal(holdReason("idle", { ...quiet, typedAgoMs: 1000 }), "typing");
  assert.equal(holdReason("idle", { ...quiet, draft: true }), "typing");
});

test("a sender waits for a final answer only while the target may still give it", () => {
  const req = msg({ id: "req", fromId: "a", toId: "b", at: 1000 });
  const yes = () => true;
  assert.equal(awaitingReply([req], "a", 2000, yes), true);
  assert.equal(awaitingReply([req], "a", 2000, () => false), false, "target finished without answering");
  assert.equal(awaitingReply([req], "b", 2000, yes), false);
  const question = msg({ id: "q", fromId: "b", toId: "a", replyTo: "req", expectsReply: true });
  assert.equal(awaitingReply([req, question], "a", 2000, yes), true, "a question back is not the answer");
  const final = msg({ id: "f", fromId: "b", toId: "a", replyTo: "req", expectsReply: false });
  assert.equal(awaitingReply([req, question, final], "a", 2000, yes), false);
  assert.equal(awaitingReply([msg({ id: "info", expectsReply: false })], "a", 2000, yes), false);
  assert.equal(awaitingReply([req], "a", 1000 + 31 * 60_000, yes), false, "old requests expire");
});

test("a turn started by an answer continues the task, one started by a new request belongs to the agent", () => {
  const req = msg({ id: "req", fromId: "a", toId: "b" });
  const answer = msg({ id: "f", fromId: "b", toId: "a", replyTo: "req", expectsReply: false });
  assert.equal(continuesOwnTask([req, answer], [answer]), true);
  assert.equal(continuesOwnTask([req], [req]), false);
  assert.equal(agentDrivenAfterTurnStart(false, { at: 0, continues: false }, 1000), true);
  assert.equal(agentDrivenAfterTurnStart(false, { at: 0, continues: true }, 1000), false);
  assert.equal(agentDrivenAfterTurnStart(true, { at: 0, continues: true }, 1000), true);
  assert.equal(agentDrivenAfterTurnStart(true, undefined, 1000), false, "a turn without a notice is the user's");
  assert.equal(agentDrivenAfterTurnStart(false, { at: 0, continues: false }, 60_000), false);
});

test("the status of an answer comes from its Status line", () => {
  assert.equal(answerStatus("Status: done\nResult: kiwi\nEvidence: none"), "done");
  assert.equal(answerStatus("Result first\n  status: Blocked because"), "blocked");
  assert.equal(answerStatus("Status: doneish"), undefined);
  assert.equal(answerStatus("kiwi"), undefined);
});

test("a cancelled request is not awaited", () => {
  assert.equal(awaitingReply([msg({ id: "req", cancelled: true })], "a", 1, () => true), false);
});

test("formatInbox ends with the reader's role and rules", () => {
  const out = formatInbox([msg({ id: "req1", text: "Check foo.ts" })], () => info("a", "Implementer", "writes code"), own);
  assert.match(out, /Message req1 from "Implementer" \(claude, session a, role: writes code\)/);
  assert.doesNotMatch(formatInbox([msg({ id: "req1" })], () => info("a", "Implementer"), own), /session a, role/);
  const footer = out.slice(out.indexOf("Check foo.ts"));
  assert.match(footer, /Your role, set by the user: Reviewer: reviews changes\. Work within it/);
  assert.match(footer, /Never edit code\.\nRun the tests\./);
  assert.match(footer, /Never hand a task back/);
  assert.ok(out.indexOf("Never edit code.") < out.indexOf("Never hand a task back"), "the shared rules come last");
  assert.match(formatInbox([], () => undefined, own), /^No new messages\.\n\n[\s\S]*Never edit code\.[\s\S]*Never hand a task back/);
  assert.equal(agentRulesText({ ...own, role: "Reviewer.", rules: "" }).includes("Reviewer.."), false);
  assert.doesNotMatch(agentRulesText({ ...own, rules: "" }), /Your rules/);
});

test("instructions explain notices, then the shared rules, then the agent's own role and rules", () => {
  const text = instructionsText(own);
  assert.match(text, /\[Project Desk\] New message from agent[\s\S]*read_messages/);
  assert.match(text, /You are the agent "Reviewer"/);
  // Long rules of the agent's own must not push the safety rules to the end.
  const order = ["read_messages", "Only the user approves risky actions", "Never hand a task back", 'You are the agent "Reviewer"', "Never edit code."]
    .map(part => text.indexOf(part));
  assert.ok(order.every(i => i >= 0), String(order));
  assert.deepEqual(order, [...order].sort((x, y) => x - y), String(order));
});

test("instructions say first how to get them in full when a client cuts them short", () => {
  const text = instructionsText({ ...own, rules: "x".repeat(4000) });
  const hint = text.indexOf("If these instructions look cut off, call read_messages");
  assert.ok(hint >= 0 && hint < 200, String(hint));
  assert.ok(text.indexOf("[Project Desk] New message from agent") > hint, "the hint comes before the rest of the intro");
});

test("the rules notice is needed only past what the provider's CLI keeps", () => {
  assert.deepEqual(INSTRUCTIONS_SAFE, { claude: 3900, codex: 5300 });
  assert.equal(rulesNoticeNeeded("claude", "x".repeat(3900)), false);
  assert.equal(rulesNoticeNeeded("claude", "x".repeat(3901)), true);
  assert.equal(rulesNoticeNeeded("codex", "x".repeat(5300)), false);
  assert.equal(rulesNoticeNeeded("codex", "x".repeat(5301)), true);
  assert.equal(rulesNoticeNeeded("claude", instructionsText(own)), false, "a short profile");
});

test("rulesRoom fits the instructions exactly", () => {
  const o = { title: "Implementer", role: "Writes code" };
  for (const provider of ["claude", "codex"] as const) {
    const room = rulesRoom(provider, o);
    const fits = instructionsText({ ...o, rules: "x".repeat(room) });
    assert.equal(fits.length, INSTRUCTIONS_SAFE[provider]);
    assert.equal(rulesNoticeNeeded(provider, fits), false);
    assert.equal(rulesNoticeNeeded(provider, instructionsText({ ...o, rules: "x".repeat(room + 1) })), true);
  }
  const long = { title: "T".repeat(80), role: "r".repeat(200) };
  const room = rulesRoom("claude", long);
  assert.ok(room >= 0 && room < rulesRoom("claude", o));
  assert.equal(instructionsText({ ...long, rules: "x".repeat(room) }).length, INSTRUCTIONS_SAFE.claude);
  assert.equal(rulesRoom("claude", { title: "T".repeat(80), role: "r".repeat(5000) }), 0);
});

test("the rules notice carries only the agent's name, shortened like a message notice", () => {
  assert.equal(rulesNotice("Reviewer"),
    "[Project Desk] You are the agent \"Reviewer\" in this project. Read your role and rules with the Project Desk read_messages tool.");
  const long = "N".repeat(41);
  const name = `${"N".repeat(39)}…`;
  assert.equal(rulesNotice(long), `[Project Desk] You are the agent "${name}" in this project. Read your role and rules with the Project Desk read_messages tool.`);
  assert.ok(messageNotice({ title: long, provider: "claude" }).includes(`"${name}"`));
  assert.equal(rulesNotice("N".repeat(40)).includes(`"${"N".repeat(40)}"`), true);
});

test("the cancel note tells the sender what was cancelled and that it may send again", () => {
  assert.equal(cancelNote({ stopped: false, cancelled: [] }), undefined);
  assert.match(STOP_NOTE, /: earlier messages not read yet were cancelled/, "not a message sent after Stop was lifted");
  assert.equal(cancelNote({ stopped: true, cancelled: [] }), `${STOP_NOTE}\nIf the user asks you to send something again, send it.`);
  assert.equal(cancelNote({ stopped: false, cancelled: [{ id: "ab12cd34", target: "Reviewer" }, { id: "ef56ab78", target: "Tester" }] }), [
    "Message ab12cd34 to \"Reviewer\" was cancelled before it was read.",
    "Message ef56ab78 to \"Tester\" was cancelled before it was read.",
    "If the user asks you to send something again, send it.",
  ].join("\n"));
  assert.ok(cancelNote({ stopped: true, cancelled: [{ id: "ab12cd34", target: "Reviewer" }] })!.startsWith(`${STOP_NOTE}\nMessage ab12cd34`));
});

test("refusals say why and what to do", () => {
  assert.match(NOT_AGENT_TEXT, /not a Project Desk agent[\s\S]*Agent profile…/);
  assert.match(NO_TOOLS_TEXT("Reviewer"), /"Reviewer"[\s\S]*restart/);
  assert.match(STOPPED_TEXT, /stopped/);
});
