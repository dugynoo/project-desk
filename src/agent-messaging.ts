/**
 * Messages between agents: sessions with a profile in one project exchange them through the
 * Project Desk MCP tools. The target's terminal gets only a one-line notice with the sender's name
 * and the agent reads the text with read_messages. The log lives only in this module's memory:
 * it is never saved, sent to hooks or phones, and it is empty after a restart.
 */
import type { AgentToolRequest, AgentToolResult } from "./ipc.ts";
import { el } from "./dom.ts";
import { t } from "./i18n.ts";
import { agentProfile, draftAfterInput, isTypedInput, isUuid, type PersistedState, type Project, type Session, type Status } from "./model.ts";
import {
  agentDrivenAfterTurnStart, answerStatus, awaitingReply, cancelNote, checkReply, continuesOwnTask, DELIVERY_GRACE_MS, endsChain, formatInbox,
  HOLD_TEXT, holdReason, instructionsText, MAX_UNATTENDED, messageNotice, newMessageId, NO_TOOLS_TEXT, NOT_AGENT_TEXT, openRequests,
  parseSendArgs, resolveTarget, rulesNotice, rulesNoticeNeeded, STOPPED_TEXT, unattendedLimitText, type AgentInfo, type AgentMessage,
  type HoldReason,
} from "./agent-messaging-rules.ts";

interface Dependencies {
  getState(): PersistedState;
  /** `messagingTools`: the running process was launched with the Project Desk MCP server. */
  runtimes: ReadonlyMap<string, { running: boolean; messagingTools?: boolean }>;
  statusOf(id: string): Status;
  modal(build: (box: HTMLElement, close: () => void) => void, onClose: () => void): void;
  select(id: string): void;
  save(): void;
  renderSidebar(): void;
  toast(text: string): void;
  /** A finish held back while the session waited for an answer that will not come now. */
  announceFinished(id: string): void;
  /**
   * The app's shared submitter: paste, Enter, more Enters for slow-paste agents; `onEntered` after the
   * first Enter. `keepRetrying`: more Enters for any agent while its turn does not start, and only
   * while it returns true.
   */
  submit(id: string, text: string, typed?: boolean, onEntered?: () => void, keepRetrying?: () => boolean): Promise<void>;
  /** Raw terminal input (Esc for "Stop agents"). */
  write(id: string, data: string): Promise<void>;
  /** Answers an agent's tool call; the hook server waits for it at most 10 s. */
  reply(requestId: string, result: AgentToolResult): Promise<void>;
  now?(): number;
  timer?(fn: () => void, ms: number): void;
}

/**
 * A notice typed into a session. `at`: its first Enter, then the submitter's last one.
 * `task`: the message it brings to do; none for the rules notice, which is the app's own setup.
 */
interface Delivery { at: number; continues: boolean; task?: string }

const MAX_LOG = 300;
/** Loop guard: two agents answering each other forever would burn both allowances. */
const RATE_COUNT = 30;
const RATE_WINDOW_MS = 10 * 60_000;
const FLUSH_MS = 2000;
/** Statuses in which an agent that got a request may still answer it. */
const ACTIVE: ReadonlySet<Status> = new Set(["working", "needs-you", "starting", "background-task"]);
/** Desk sees its turns start, so typing since the last start means a half-written prompt. */
const tracked = (s: Session) => s.provider === "claude" || s.provider === "antigravity" || (s.provider === "codex" && isUuid(s.agentSessionId));

/** Statuses of an agent turn that "Stop agents" interrupts with Esc. */
const INTERRUPTIBLE: ReadonlySet<Status> = new Set(["working", "needs-you"]);
const clip = (text: string, max = 300) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Display only; agents address sessions by the full id from list_sessions. */
const short = (id: string) => id.slice(0, 8);
const ok = (text: string): AgentToolResult => ({ ok: true, text });
const fail = (text: string): AgentToolResult => ({ ok: false, text });

export function createAgentMessaging(deps: Dependencies) {
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? ((fn: () => void, ms: number) => { setTimeout(fn, ms); });
  const log: AgentMessage[] = [];
  /** Incoming messages per session not yet seen by the user. */
  const unseen = new Map<string, number>();
  /** Agent messages per project since the user last typed in one of its sessions. */
  const unattended = new Map<string, number>();
  /** Projects whose agents the user stopped: no messages until the user types in one of their sessions. */
  const stoppedProjects = new Set<string>();
  /** How many times the user stopped each project's agents: a notice begun before a Stop presses no more Enters. */
  const stops = new Map<string, number>();
  /** Agents of a project the user stopped that have not been told yet; their next tool result says so. */
  const stopUntold = new Set<string>();
  /** Cancelled messages whose sender has been told. */
  const cancelReported = new Set<string>();
  let refreshOpen: (() => void) | undefined;
  /** Sessions with unread messages whose notice waits until the agent is free; value = latest sender. */
  const pending = new Map<string, string>();
  /** Notice being typed: from the paste until the submitter's last Enter, so notices never overlap. */
  const delivering = new Map<string, Delivery>();
  /** Last notice typed into a session (after its first Enter). */
  const deliveries = new Map<string, Delivery>();
  /** Sessions working on a task another agent gave them (value = that message): their finishes do not notify the user. */
  const agentDriven = new Map<string, string>();
  /** Last final answer a session got since the user typed in it. */
  const answers = new Map<string, string>();
  /** Sessions whose finish was held back because they wait for an answer. */
  const deferred = new Set<string>();
  const lastTyped = new Map<string, number>();
  /**
   * Approximate length of the half-written prompt in a session's input since the agent's last turn
   * start (`draftAfterInput`); `Infinity` when unknown. Only the number, never the characters.
   */
  const draft = new Map<string, number>();
  const hasDraft = (s: Session) => (draft.get(s.id) ?? 0) > 0 && tracked(s);
  /** Agents whose CLI cut their instructions short; the rules notice waits until they are free. */
  const rulesPending = new Set<string>();
  /**
   * Instructions each agent last got in full (from the rules notice or read_messages). Only in
   * memory: after a restart of the app a resumed agent is told again.
   */
  const rulesDelivered = new Map<string, string>();
  /** Sessions whose current turn the rules notice started: the agent's own setup, not the user's. */
  const setupTurns = new Set<string>();
  let scheduled = false;

  const sessionById = (id: string) => deps.getState().sessions.find(s => s.id === id);
  /** An agent is a session with a profile of its own project; nothing else gets notices or tools. */
  const isAgent = (s: Session | undefined): s is Session => s !== undefined && agentProfile(deps.getState(), s) !== undefined;
  /**
   * The agent's CLI runs. After a Claude agent exits only its shell is left, and a notice would be
   * typed into the shell; Codex reports no exit, so an exited Codex still counts as running.
   */
  const running = (id: string) => deps.runtimes.get(id)?.running === true && deps.statusOf(id) !== "agent-exited";
  const hasTools = (id: string) => deps.runtimes.get(id)?.messagingTools === true;

  /**
   * The agent's current instructions when its CLI cuts them short and it has not read them in full
   * yet; undefined when it needs no rules notice.
   */
  function rulesToTell(s: Session): string | undefined {
    const profile = agentProfile(deps.getState(), s);
    if (!profile || (s.provider !== "claude" && s.provider !== "codex")) return undefined;
    const text = instructionsText({ title: s.title, role: profile.role, rules: profile.rules });
    return rulesNoticeNeeded(s.provider, text) && rulesDelivered.get(s.id) !== text ? text : undefined;
  }

  /** Marks or unmarks the agent for the rules notice; only a running agent with the tools can read them. */
  function markRules(s: Session) {
    if (running(s.id) && hasTools(s.id) && rulesToTell(s) !== undefined) rulesPending.add(s.id);
    else rulesPending.delete(s.id);
  }

  function cancel(messages: readonly AgentMessage[]) {
    for (const m of messages) if (!m.read) { m.read = true; m.cancelled = true; }
  }

  function hold(target: Session, at: number): HoldReason | undefined {
    if (delivering.has(target.id)) return "busy";
    const d = deliveries.get(target.id);
    return holdReason(deps.statusOf(target.id), {
      typedAgoMs: at - (lastTyped.get(target.id) ?? 0),
      draft: hasDraft(target),
      deliveredAgoMs: d ? at - d.at : Infinity,
    });
  }

  function mayAnswer(targetId: string, at: number): boolean {
    if (!running(targetId)) return false;
    if (pending.has(targetId) || delivering.has(targetId) || ACTIVE.has(deps.statusOf(targetId))) return true;
    const d = deliveries.get(targetId);
    return d !== undefined && at - d.at < DELIVERY_GRACE_MS;
  }

  const awaiting = (id: string, at: number) => awaitingReply(log, id, at, target => mayAnswer(target, at));

  /**
   * An answer to the session's own request is still to be typed, or the turn it starts is still to
   * be reported. Once a final answer is in the log its sender no longer awaits it, but that turn may
   * come up to the grace later; a finish announced before then would notify the user twice.
   * A notice with only new requests does not count: the turn it starts is not this task. Nor does
   * one held for the user's half-written prompt: it waits for the user, who should hear of the finish.
   */
  function answerAhead(id: string, at: number): boolean {
    const d = deliveries.get(id);
    if (d?.continues && at - d.at < DELIVERY_GRACE_MS) return true;
    if (!delivering.has(id)) {
      const target = sessionById(id);
      if (!pending.has(id) || !target || hold(target, at) === "typing") return false;
    }
    return continuesOwnTask(log, log.filter(m => m.toId === id && !m.read));
  }

  /**
   * Types the notice for the target's unread messages. Resolves true once the first Enter is
   * written (the submitter's further Enters go on in the background: a tool call must not wait
   * for them) and false when nothing reached the terminal; those messages are then cancelled.
   */
  function deliver(target: Session): Promise<boolean> {
    const senderId = pending.get(target.id);
    pending.delete(target.id);
    const inbox = log.filter(m => m.toId === target.id && !m.read);
    // The agent already read them on its own.
    if (!inbox.length) return Promise.resolve(true);
    const from = sessionById(senderId ?? "") ?? sessionById(inbox[inbox.length - 1].fromId);
    if (!from) return Promise.resolve(true);
    const task = [...inbox].reverse().find(m => m.expectsReply) ?? inbox[inbox.length - 1];
    const delivery: Delivery = { at: 0, continues: continuesOwnTask(log, inbox), task: task.id };
    return typeNotice(target, messageNotice(from), delivery, () => {}, () => cancel(inbox));
  }

  /**
   * Types one notice with the shared submitter. `entered` runs at the first Enter, `failed` when
   * nothing reached the terminal. Resolves true at the first Enter (the submitter's further Enters
   * go on in the background: a tool call must not wait for them) and false after a failed write.
   */
  function typeNotice(target: Session, text: string, delivery: Delivery, entered: () => void, failed: () => void): Promise<boolean> {
    delivering.set(target.id, delivery);
    return new Promise(resolve => {
      let done = false;
      const onEntered = () => {
        if (done) return;
        done = true;
        delivery.at = now();
        deliveries.set(target.id, delivery);
        entered();
        resolve(true);
      };
      const settled = () => {
        delivering.delete(target.id);
        // The submitter returns right after its last Enter: a slow-paste agent (Codex) may start
        // its turn only then, up to 17.5 s after the first, so the grace window starts here.
        if (done) delivery.at = now();
        else {
          failed();
          resolve(false);
        }
        deps.renderSidebar();
        refreshOpen?.();
      };
      // Called right away; a submitter that throws counts as a failed write. Enter is repeated for
      // Claude too: right after a resume its TUI may still be loading and lose the first one.
      // "Stop agents" ends the repeats: a late Enter would send the notice after the brake.
      const generation = stops.get(target.projectId) ?? 0;
      const keepRetrying = () => (stops.get(target.projectId) ?? 0) === generation;
      new Promise<void>(go => go(deps.submit(target.id, text, false, onEntered, keepRetrying))).then(settled, settled);
    });
  }

  /**
   * Tells the agent to read its role and rules with read_messages: one line with only its name.
   * A failed write is not retried; the next start of the agent or change of its rules tries again.
   */
  function deliverRules(target: Session, instructions: string) {
    rulesPending.delete(target.id);
    void typeNotice(target, rulesNotice(target.title), { at: 0, continues: false }, () => rulesDelivered.set(target.id, instructions), () => {});
  }

  function flush() {
    const at = now();
    // A session that is no longer an agent cannot read its messages; it never gets a notice.
    cancel(log.filter(m => !m.read && !isAgent(sessionById(m.toId))));
    // Nor is it told of a Stop later, should it become an agent again (closed, profile removed or deleted).
    for (const id of [...stopUntold]) if (!isAgent(sessionById(id))) stopUntold.delete(id);
    for (const id of [...pending.keys()]) {
      const target = sessionById(id);
      if (!isAgent(target)) { pending.delete(id); continue; }
      // Held until it runs again (restarted, or `/clear` ending and restarting the agent).
      if (!running(id)) continue;
      if (!hasTools(id)) {
        // Restarted without the tools: it could not read them.
        pending.delete(id);
        cancel(log.filter(m => m.toId === id));
        continue;
      }
      if (hold(target, at)) continue;
      void deliver(target).then(() => { deps.renderSidebar(); refreshOpen?.(); });
    }
    // After the message notices: the read_messages that one brings gives the agent its rules too.
    for (const id of [...rulesPending]) {
      const target = sessionById(id);
      // Exited, restarted without the tools, no longer an agent or got its rules meanwhile: its next start decides again.
      const instructions = target && running(id) && hasTools(id) ? rulesToTell(target) : undefined;
      if (!target || instructions === undefined) { rulesPending.delete(id); continue; }
      if (hold(target, at)) continue;
      deliverRules(target, instructions);
    }
    for (const id of [...deferred]) {
      const status = deps.statusOf(id);
      if (status !== "done" && status !== "idle") { deferred.delete(id); continue; }
      if (awaiting(id, at) || answerAhead(id, at)) continue;
      deferred.delete(id);
      deps.announceFinished(id);
    }
    schedule();
  }

  function schedule() {
    if (scheduled || (!pending.size && !deferred.size && !rulesPending.size)) return;
    scheduled = true;
    timer(() => { scheduled = false; flush(); }, FLUSH_MS);
  }

  /** Cancellations the agent has not been told of yet, as a note; marks them told. */
  function cancelNoteFor(id: string): string | undefined {
    const stopped = stopUntold.delete(id);
    const cancelled = log.filter(m => m.fromId === id && m.cancelled && !cancelReported.has(m.id));
    for (const m of cancelled) cancelReported.add(m.id);
    return cancelNote({ stopped, cancelled: cancelled.map(m => ({ id: m.id, target: titleOf(m.toId) })) });
  }

  async function handle(req: AgentToolRequest): Promise<AgentToolResult> {
    const state = deps.getState();
    const from = state.sessions.find(s => s.id === req.from);
    if (!from) return fail("This session is no longer in Project Desk.");
    const own = agentProfile(state, from);
    const p = state.projects.find(x => x.id === from.projectId);
    if (!own || !p) return fail(NOT_AGENT_TEXT);
    // Only the running agent speaks for its session: an exited launch's key may still be on disk.
    if (!running(from.id)) return fail("This agent session is not running in Project Desk.");
    const reader = { title: from.title, role: own.role, rules: own.rules };
    // Asked by the MCP server at the agent's start, not by the agent: the text becomes its instructions,
    // which Claude Code cuts past a length (see rulesNoticeNeeded), so it carries no note.
    if (req.tool === "instructions") return ok(instructionsText(reader));
    // Answers to cancelled messages will not come: the agent hears it in its next tool result.
    const note = cancelNoteFor(from.id);
    const agents = state.sessions.flatMap(s => {
      const profile = s.projectId === p.id ? agentProfile(state, s) : undefined;
      return profile ? [{ s, profile }] : [];
    });
    if (req.tool === "list_sessions") {
      return ok(JSON.stringify({
        // A field of its own, so the result stays valid JSON.
        ...(note ? { notice: note } : {}),
        project: p.name,
        you: from.id,
        sessions: agents.map(({ s, profile }) => {
          return {
            id: s.id, name: s.title, provider: s.provider, profile: profile.name, role: profile.role, status: deps.statusOf(s.id),
            running: running(s.id), messages: hasTools(s.id), ...(s.id === from.id ? { you: true } : {}),
          };
        }),
      }, null, 2));
    }
    const result = await answer(req, state, from, reader, p, agents.map(a => a.s));
    return note ? { ...result, text: `${note}\n\n${result.text}` } : result;
  }

  /** read_messages and send_message for a verified agent. */
  async function answer(
    req: AgentToolRequest, state: PersistedState, from: Session, reader: { title: string; role: string; rules: string }, p: Project,
    peers: readonly Session[],
  ): Promise<AgentToolResult> {
    if (req.tool === "read_messages") {
      const inbox = log.filter(m => m.toId === from.id && !m.read);
      for (const m of inbox) m.read = true;
      if (inbox.length) refreshOpen?.();
      // The answer ends with the reader's full role and rules.
      rulesDelivered.set(from.id, instructionsText(reader));
      rulesPending.delete(from.id);
      const sender = (id: string): AgentInfo | undefined => {
        const s = state.sessions.find(x => x.id === id);
        if (!s) return undefined;
        const role = agentProfile(state, s)?.role;
        return { id: s.id, title: s.title, provider: s.provider, ...(role ? { role } : {}) };
      };
      return ok(formatInbox(inbox, sender, reader));
    }
    if (stoppedProjects.has(p.id)) return fail(STOPPED_TEXT);
    const args = parseSendArgs(req.args);
    if (typeof args === "string") return fail(args);
    const original = args.replyTo ? checkReply(log, from.id, args.replyTo) : undefined;
    if (typeof original === "string") return fail(original);
    const named = args.to ? resolveTarget(peers, args.to) : undefined;
    if (typeof named === "string") return fail(named);
    const target = original ? peers.find(s => s.id === original.fromId) : named;
    if (!target) return fail("The sender of that message is no longer an agent in this project.");
    if (original && named && named.id !== target.id) return fail(`Message ${original.id} came from "${target.title}"; an answer goes to its sender.`);
    if (target.id === from.id) return fail("That is your own session.");
    const expectsReply = args.expectsReply ?? !original;
    const sent = unattended.get(p.id) ?? 0;
    if (sent >= MAX_UNATTENDED && !endsChain({ replyTo: original?.id, expectsReply })) return fail(unattendedLimitText(sent));
    const at = now();
    if (log.filter(m => m.projectId === p.id && m.at > at - RATE_WINDOW_MS).length >= RATE_COUNT) {
      return fail(`Message limit reached (${RATE_COUNT} per 10 minutes in this project). Stop and report to the user.`);
    }
    if (!running(target.id)) return fail(`"${target.title}" is not running. Ask the user to start it.`);
    if (!hasTools(target.id)) return fail(NO_TOOLS_TEXT(target.title));
    // In the inbox before the notice, so an agent that reacts at once finds it.
    const message: AgentMessage = {
      id: newMessageId(log), projectId: p.id, fromId: from.id, toId: target.id, text: args.text, at, expectsReply,
      ...(original ? { replyTo: original.id } : {}),
    };
    log.push(message);
    const held = hold(target, at);
    pending.set(target.id, from.id);
    if (held) schedule();
    else if (!await deliver(target)) {
      // Other sends may have trimmed it out of the log meanwhile.
      const index = log.indexOf(message);
      if (index >= 0) log.splice(index, 1);
      deps.renderSidebar();
      refreshOpen?.();
      return fail(`Could not deliver the message to "${target.title}".`);
    }
    if (endsChain(message)) answers.set(target.id, message.id);
    if (log.length > MAX_LOG) for (const m of log.splice(0, log.length - MAX_LOG)) cancelReported.delete(m.id);
    unattended.set(p.id, sent + 1);
    if (deps.getState().ui.activeSessionId !== target.id) unseen.set(target.id, (unseen.get(target.id) ?? 0) + 1);
    deps.renderSidebar();
    refreshOpen?.();
    const next = expectsReply
      ? "Its answer arrives later as a new prompt in your terminal; finish your other work and end your turn, do not wait or poll."
      : "It will not answer.";
    const where = held
      ? `Message ${message.id} waits in the inbox of "${target.title}" (${target.provider}): ${HOLD_TEXT[held]}. Project Desk delivers it as soon as it is free.`
      : `Delivered to "${target.title}" (${target.provider}) as message ${message.id}.`;
    return ok(`${where} ${next} If the user stops the agents before it is read, it is cancelled.`);
  }

  /** The answer to one tool call; `onRequest` sends it back to the agent. */
  async function request(req: AgentToolRequest): Promise<AgentToolResult> {
    try {
      return await handle(req);
    } catch {
      return fail("Project Desk could not handle the request.");
    }
  }

  function onRequest(req: AgentToolRequest) {
    void request(req).then(result => deps.reply(req.requestId, result)).catch(() => {});
  }

  /** The user typed in a session: agents of its project may message each other again (also after
   *  "Stop agents"), and the session works for the user, not for an agent. */
  function typed(sessionId: string) {
    const projectId = sessionById(sessionId)?.projectId;
    if (projectId) {
      unattended.delete(projectId);
      if (stoppedProjects.delete(projectId)) deps.renderSidebar();
    }
    lastTyped.set(sessionId, now());
    agentDriven.delete(sessionId);
    setupTurns.delete(sessionId);
    deliveries.delete(sessionId);
    answers.delete(sessionId);
  }

  const titleOf = (id: string) => sessionById(id)?.title ?? short(id);
  const entries = (projectId: string) => log.filter(m => m.projectId === projectId);

  /**
   * What the session does in an exchange between agents, for its sidebar row. A message held for the
   * user's half-written prompt comes first: it is the one that needs the user.
   */
  function activity(sessionId: string): { kind: "held" | "waits" | "task" | "answer"; text: string; hint: string } | undefined {
    const s = sessionById(sessionId);
    if (!isAgent(s)) return undefined;
    const sender = pending.get(sessionId);
    if (sender !== undefined && hasDraft(s)) {
      return { kind: "held", text: t("messaging.held"), hint: t("messaging.heldHint", { name: titleOf(sender) }) };
    }
    const at = now();
    const open = openRequests(log, sessionId, at, target => mayAnswer(target, at));
    if (open.length) {
      const m = open[open.length - 1];
      const name = titleOf(m.toId);
      return { kind: "waits", text: t("messaging.waits", { name }), hint: t("messaging.waitsHint", { name, text: clip(m.text) }) };
    }
    const task = log.find(m => m.id === agentDriven.get(sessionId));
    if (task && ACTIVE.has(deps.statusOf(sessionId))) {
      const name = titleOf(task.fromId);
      return { kind: "task", text: t("messaging.task", { name }), hint: t("messaging.taskHint", { name, text: clip(task.text) }) };
    }
    const answer = log.find(m => m.id === answers.get(sessionId));
    if (answer) {
      const name = titleOf(answer.fromId);
      const status = answerStatus(answer.text);
      return {
        kind: "answer", text: t(status ? "messaging.answer" : "messaging.answerPlain", { name, status: status ?? "" }),
        hint: t("messaging.answerHint", { name, text: clip(answer.text, 600) }),
      };
    }
    return undefined;
  }

  /** Agents of the project are in an exchange the user may want to stop. */
  function busy(projectId: string): boolean {
    const ids = deps.getState().sessions.filter(s => s.projectId === projectId).map(s => s.id);
    const at = now();
    // The rules notice is the app's own setup, not an exchange between agents.
    return ids.some(id => pending.has(id) || delivering.get(id)?.task !== undefined || (agentDriven.has(id) && ACTIVE.has(deps.statusOf(id)))
      || awaiting(id, at));
  }

  /**
   * The user's brake: undelivered messages cancelled, agents working on another agent's task
   * interrupted, and no messages in the project until the user types in one of its sessions.
   */
  function stop(projectId: string) {
    const sessions = deps.getState().sessions.filter(s => s.projectId === projectId);
    cancel(entries(projectId));
    let interrupted = 0;
    for (const s of sessions) {
      const id = s.id;
      if (agentDriven.has(id) && isAgent(s) && INTERRUPTIBLE.has(deps.statusOf(id)) && deps.runtimes.get(id)?.running) {
        void deps.write(id, "\x1b").catch(() => {});
        interrupted++;
      }
      pending.delete(id); deferred.delete(id); agentDriven.delete(id); deliveries.delete(id);
      // Nothing Desk was about to type goes in after the brake; a later start or rules change tells the agent again.
      rulesPending.delete(id);
      // Nothing is typed to tell the agents either: each hears it in its next tool result.
      if (isAgent(s)) stopUntold.add(id);
    }
    stoppedProjects.add(projectId);
    // Notices being typed press no more Enters.
    stops.set(projectId, (stops.get(projectId) ?? 0) + 1);
    deps.renderSidebar();
    refreshOpen?.();
    deps.toast(t("messaging.stopped", { n: interrupted }));
  }

  function messageState(m: AgentMessage): string {
    if (m.cancelled) return t("messaging.stateCancelled");
    if (m.read) return t("messaging.stateRead");
    return t(pending.has(m.toId) ? "messaging.stateHeld" : "messaging.stateDelivered");
  }

  function show(p: Project) {
    deps.modal((box, close) => {
      const head = el("div", "messaging-head");
      const title = el("h3", "", t("messaging.title", { name: p.name }));
      const stopBtn = el("button", "danger", t("messaging.stop"));
      stopBtn.title = t("messaging.stopHint");
      stopBtn.onclick = () => stop(p.id);
      head.append(title, stopBtn);
      const list = el("div", "messaging-list");
      /** What the list shows: a refresh (any status change in the app) that would show the same keeps the reader's place and selection. */
      let shown: string | undefined;
      const render = () => {
        stopBtn.hidden = !busy(p.id);
        const items = entries(p.id);
        const view = JSON.stringify(items.map(m => [m.id, titleOf(m.fromId), titleOf(m.toId), messageState(m)]));
        if (view === shown) return;
        shown = view;
        // New messages scroll into view only for a reader who is at the end of the list.
        const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
        if (!items.length) { list.replaceChildren(el("p", "note", t("messaging.empty"))); return; }
        list.replaceChildren(...items.map(m => {
          const row = el("div", "messaging-item");
          const meta = el("div", "messaging-meta");
          meta.append(el("span", "messaging-time", new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
            el("span", "", `${titleOf(m.fromId)} → ${titleOf(m.toId)}`));
          const kind = m.replyTo === undefined ? t(m.expectsReply ? "messaging.kindRequest" : "messaging.kindInfo")
            : t(m.expectsReply ? "messaging.kindQuestion" : "messaging.kindAnswer");
          const status = m.replyTo !== undefined && !m.expectsReply ? answerStatus(m.text) : undefined;
          meta.append(el("span", `messaging-chip${status ? ` ${status}` : ""}`, status ? `${kind} · ${status}` : kind),
            el("span", "messaging-state", messageState(m)));
          const open = el("button", "messaging-open", t("messaging.open"));
          open.onclick = () => { close(); deps.select(m.toId); };
          meta.append(open);
          row.append(meta, el("div", "messaging-text", m.text));
          return row;
        }));
        if (atEnd) list.scrollTop = list.scrollHeight;
      };
      const actions = el("div", "actions");
      const closeBtn = el("button", "primary", t("common.close"));
      closeBtn.onclick = close;
      actions.append(closeBtn);
      box.classList.add("messaging-modal");
      box.append(head, list, actions);
      // Rendered once the list is in the window, so it opens at the newest message.
      render();
      refreshOpen = render;
    }, () => { refreshOpen = undefined; });
  }

  return {
    onRequest,
    request,
    show,
    activity,
    busy,
    stop,
    stopped: (projectId: string) => stoppedProjects.has(projectId),
    count: (projectId: string) => entries(projectId).length,
    /** Read-only view of the project's messages (the window and tests). */
    log: (projectId: string): readonly AgentMessage[] => entries(projectId),
    unseen: (sessionId: string) => unseen.get(sessionId) ?? 0,
    seen(sessionId: string) { if (unseen.delete(sessionId)) deps.renderSidebar(); },
    /**
     * A prompt from a template or the phone: the user's input like typing. How much of it stays in
     * the input is unknown until the agent's turn starts, so notices wait for it.
     */
    userInput(sessionId: string) {
      typed(sessionId);
      const before = draft.get(sessionId) ?? 0;
      draft.set(sessionId, Infinity);
      // The row of a target with a pending notice now says it waits for this prompt.
      if (pending.has(sessionId) && before === 0) deps.renderSidebar();
    },
    /**
     * Every chunk of input written into a session's terminal. Typed or pasted text counts as the
     * user's input; every key updates the length of the half-written prompt, and a held notice
     * goes once it is sent (its turn starts) or deleted. Keeps only that number, never the characters.
     */
    terminalInput(sessionId: string, data: string) {
      if (isTypedInput(data)) typed(sessionId);
      const status = deps.statusOf(sessionId);
      // A key may answer a dialog over the draft; Claude also stays needs-you while an approved tool
      // runs, and its prompt takes a follow-up meanwhile. So there, no key lowers or clears the draft.
      const mode = status === "needs-you" ? "dialog" : status === "working" || status === "background-task" ? "turn" : "idle";
      const before = draft.get(sessionId) ?? 0;
      const after = draftAfterInput(before, data, mode);
      if (after > 0) draft.set(sessionId, after);
      else draft.delete(sessionId);
      // Deleting text is typing too: the quiet period still applies.
      if (after !== before) lastTyped.set(sessionId, now());
      // The row of a target with a pending notice says whether it waits for this draft.
      if (pending.has(sessionId) && (before > 0) !== (after > 0)) deps.renderSidebar();
    },
    turnStarted(sessionId: string) {
      const was = agentDriven.has(sessionId);
      const d = deliveries.get(sessionId);
      const at = now();
      if (d && d.task === undefined && at - d.at <= DELIVERY_GRACE_MS) {
        // The rules notice started it: the agent reads its rules. An exchange it is in stays as it was.
        setupTurns.add(sessionId);
      } else {
        setupTurns.delete(sessionId);
        if (!agentDrivenAfterTurnStart(was, d, at)) agentDriven.delete(sessionId);
        else if (d?.task !== undefined && !d.continues) agentDriven.set(sessionId, d.task);
        deferred.delete(sessionId);
      }
      deliveries.delete(sessionId);
      draft.delete(sessionId);
    },
    /**
     * A finish that should not notify the user: the agent did a task another agent gave it or
     * read its rules after the rules notice, or it waits for an answer (then it notifies once the
     * agents it waits for are done) or for the turn an answer it got starts.
     */
    quietFinish(sessionId: string, next: Status): boolean {
      if (next !== "done" || !isAgent(sessionById(sessionId))) return false;
      if (agentDriven.has(sessionId)) return true;
      const at = now();
      // A rules turn is quiet; one that comes while the agent waits for an answer keeps its finish held.
      if (!awaiting(sessionId, at) && !answerAhead(sessionId, at)) return setupTurns.has(sessionId);
      deferred.add(sessionId);
      schedule();
      return true;
    },
    /** A status changed: held notices and held finishes may go now. */
    statusChanged() { flush(); refreshOpen?.(); },
    /**
     * The session's process started. An agent whose CLI cuts its instructions short gets the rules
     * notice once it is free, unless it already read these rules in this run of the app.
     */
    sessionStarted(sessionId: string) {
      // A new process has an empty prompt.
      draft.delete(sessionId);
      const s = sessionById(sessionId);
      if (s) markRules(s);
      schedule();
    },
    /** A profile was saved: its running agents that cannot see the new rules in full are told to read them. */
    rulesChanged(profileId: string) {
      const state = deps.getState();
      for (const s of state.sessions) if (agentProfile(state, s)?.id === profileId) markRules(s);
      flush();
    },
  };
}
