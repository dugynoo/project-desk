/**
 * SPIKE (prototype): agents in one project message each other through Desk's MCP tools.
 * The target terminal gets a short notice and the agent reads the text with read_messages.
 * The log stays in memory only and is lost on restart.
 */
import { call, type AgentToolRequest, type AgentToolResult } from "./ipc.ts";
import { el } from "./dom.ts";
import { t } from "./i18n.ts";
import { isUuid, normalizeRole, pasteSequence, ROLE_MAX, type PersistedState, type Project, type Provider, type Session, type Status } from "./model.ts";
import {
  agentDrivenAfterTurnStart, answerStatus, awaitingReply, checkReply, continuesOwnTask, DELIVERY_GRACE_MS, endsChain, formatInbox,
  HOLD_TEXT, holdReason, MAX_UNATTENDED, messageNotice, newMessageId, openRequests, parseSendArgs, resolveTarget, unattendedLimitText,
  type AgentMessage, type HoldReason,
} from "./agent-messaging-rules.ts";

interface Dependencies {
  getState(): PersistedState;
  runtimes: ReadonlyMap<string, { running: boolean }>;
  statusOf(id: string): Status;
  modal(build: (box: HTMLElement, close: () => void) => void, onClose: () => void): void;
  select(id: string): void;
  save(): void;
  renderSidebar(): void;
  toast(text: string): void;
  /** A finish held back while the session waited for an answer that will not come now. */
  announceFinished(id: string): void;
}

const AGENTS: ReadonlySet<Provider> = new Set(["claude", "codex", "antigravity"]);
const MAX_LOG = 300;
/**
 * Codex (and probably AGY) on Windows receives a paste as a stream of key presses and an Enter
 * that arrives while it is still reading them becomes a newline in the text instead of sending
 * it (measured: 122 characters need more than 150 ms, 335 more than 400 ms). The terminal
 * therefore gets only a short notice; the text is fetched with read_messages.
 */
const ENTER_DELAY_MS: Partial<Record<Provider, number>> = { claude: 150 };
const DEFAULT_ENTER_DELAY_MS = 1000;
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
  const log: AgentMessage[] = [];
  /** Incoming messages per session not yet seen by the user. */
  const unseen = new Map<string, number>();
  /** Agent messages per project since the user last typed in one of its sessions. */
  const unattended = new Map<string, number>();
  let refreshOpen: (() => void) | undefined;
  /** Sessions with unread messages whose notice waits until the agent is free; value = latest sender. */
  const pending = new Map<string, string>();
  const delivering = new Set<string>();
  /** Last notice typed into a session, whether it continues the session's own task, and the message it brought. */
  const deliveries = new Map<string, { at: number; continues: boolean; task: string }>();
  /** Sessions working on a task another agent gave them (value = that message): their finishes do not notify the user. */
  const agentDriven = new Map<string, string>();
  /** Last final answer a session got since the user typed in it. */
  const answers = new Map<string, string>();
  /** Sessions whose finish was held back because they wait for an answer. */
  const deferred = new Set<string>();
  const lastTyped = new Map<string, number>();
  /** Typed since the agent's last turn start: possibly a half-written prompt in its input. */
  const draft = new Set<string>();
  let timer: number | undefined;

  const write = (id: string, data: string) => call("pty_write", { id, data });
  const sessionById = (id: string) => deps.getState().sessions.find(s => s.id === id);

  function hold(target: Session, now: number): HoldReason | undefined {
    if (delivering.has(target.id)) return "busy";
    const d = deliveries.get(target.id);
    return holdReason(deps.statusOf(target.id), {
      typedAgoMs: now - (lastTyped.get(target.id) ?? 0),
      draft: draft.has(target.id) && tracked(target),
      deliveredAgoMs: d ? now - d.at : Infinity,
    });
  }

  function mayAnswer(targetId: string, now: number): boolean {
    if (deps.runtimes.get(targetId)?.running !== true) return false;
    if (pending.has(targetId) || delivering.has(targetId) || ACTIVE.has(deps.statusOf(targetId))) return true;
    const d = deliveries.get(targetId);
    return d !== undefined && now - d.at < DELIVERY_GRACE_MS;
  }

  const awaiting = (id: string, now: number) => awaitingReply(log, id, now, target => mayAnswer(target, now));

  /** Types the notice for the target's unread messages; false when the terminal refused it. */
  async function deliver(target: Session): Promise<boolean> {
    const senderId = pending.get(target.id);
    pending.delete(target.id);
    const inbox = log.filter(m => m.toId === target.id && !m.read);
    // The agent already read them on its own.
    if (!inbox.length) return true;
    const from = sessionById(senderId ?? "") ?? sessionById(inbox[inbox.length - 1].fromId);
    if (!from) return true;
    delivering.add(target.id);
    try {
      await write(target.id, pasteSequence(messageNotice(from)));
      await new Promise(r => setTimeout(r, ENTER_DELAY_MS[target.provider] ?? DEFAULT_ENTER_DELAY_MS));
      await write(target.id, "\r");
      const task = [...inbox].reverse().find(m => m.expectsReply) ?? inbox[inbox.length - 1];
      deliveries.set(target.id, { at: Date.now(), continues: continuesOwnTask(log, inbox), task: task.id });
      return true;
    } catch {
      return false;
    } finally {
      delivering.delete(target.id);
    }
  }

  function flush() {
    const now = Date.now();
    for (const id of [...pending.keys()]) {
      const target = sessionById(id);
      if (!target) { pending.delete(id); continue; }
      if (deps.runtimes.get(id)?.running !== true || hold(target, now)) continue;
      void deliver(target).then(() => { deps.renderSidebar(); refreshOpen?.(); schedule(); });
    }
    for (const id of [...deferred]) {
      const status = deps.statusOf(id);
      if (status !== "done" && status !== "idle") { deferred.delete(id); continue; }
      if (awaiting(id, now)) continue;
      deferred.delete(id);
      deps.announceFinished(id);
    }
    schedule();
  }

  function schedule() {
    if (timer !== undefined || (!pending.size && !deferred.size)) return;
    timer = window.setTimeout(() => { timer = undefined; flush(); }, FLUSH_MS);
  }

  async function handle(req: AgentToolRequest): Promise<AgentToolResult> {
    const state = deps.getState();
    const from = state.sessions.find(s => s.id === req.from);
    if (!from) return fail("This session is no longer in Project Desk.");
    const p = state.projects.find(x => x.id === from.projectId);
    if (!p?.agentMessaging) return fail("The user turned off agent messaging for this project in Project Desk.");
    const peers = state.sessions.filter(s => s.projectId === p.id && AGENTS.has(s.provider));
    if (req.tool === "read_messages") {
      const inbox = log.filter(m => m.toId === from.id && !m.read);
      if (!inbox.length) return ok("No new messages.");
      for (const m of inbox) m.read = true;
      return ok(formatInbox(inbox, id => state.sessions.find(s => s.id === id), from.role));
    }
    if (req.tool === "list_sessions") {
      return ok(JSON.stringify({
        project: p.name,
        you: from.id,
        sessions: peers.map(s => ({
          id: s.id, name: s.title, provider: s.provider, ...(s.role ? { role: s.role } : {}), status: deps.statusOf(s.id),
          running: deps.runtimes.get(s.id)?.running === true, ...(s.id === from.id ? { you: true } : {}),
        })),
      }, null, 2));
    }
    const args = parseSendArgs(req.args);
    if (typeof args === "string") return fail(args);
    const original = args.replyTo ? checkReply(log, from.id, args.replyTo) : undefined;
    if (typeof original === "string") return fail(original);
    const named = args.to ? resolveTarget(peers, args.to) : undefined;
    if (typeof named === "string") return fail(named);
    const target = original ? peers.find(s => s.id === original.fromId) : named;
    if (!target) return fail("The sender of that message is no longer in this project.");
    if (original && named && named.id !== target.id) return fail(`Message ${original.id} came from "${target.title}"; an answer goes to its sender.`);
    if (target.id === from.id) return fail("That is your own session.");
    const expectsReply = args.expectsReply ?? !original;
    const sent = unattended.get(p.id) ?? 0;
    if (sent >= MAX_UNATTENDED && !endsChain({ replyTo: original?.id, expectsReply })) return fail(unattendedLimitText(sent));
    if (deps.runtimes.get(target.id)?.running !== true) return fail(`"${target.title}" is not running. Ask the user to start it.`);
    const now = Date.now();
    if (log.filter(m => m.projectId === p.id && m.at > now - RATE_WINDOW_MS).length >= RATE_COUNT) {
      return fail(`Message limit reached (${RATE_COUNT} per 10 minutes in this project). Stop and report to the user.`);
    }
    // In the inbox before the notice, so an agent that reacts at once finds it.
    const message: AgentMessage = {
      id: newMessageId(log), projectId: p.id, fromId: from.id, toId: target.id, text: args.text, at: now, expectsReply,
      ...(original ? { replyTo: original.id } : {}),
    };
    log.push(message);
    const held = hold(target, now);
    pending.set(target.id, from.id);
    if (held) schedule();
    else if (!await deliver(target)) {
      log.splice(log.indexOf(message), 1);
      return fail(`Could not deliver the message to "${target.title}".`);
    }
    if (endsChain(message)) answers.set(target.id, message.id);
    if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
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
    return ok(`${where} ${next}`);
  }

  function onRequest(req: AgentToolRequest) {
    void handle(req)
      .catch(() => fail("Project Desk could not handle the request."))
      .then(result => call("agent_tool_reply", { requestId: req.requestId, result }))
      .catch(() => {});
  }

  /** The user's one-line description of what the agent does here; other agents see it. */
  function editRole(s: Session) {
    deps.modal((box, close) => {
      box.append(el("h3", "", t("messaging.roleTitle", { name: s.title })), el("p", "note", t("messaging.roleHint")));
      const input = el("input") as HTMLInputElement;
      input.className = "messaging-role-input";
      input.maxLength = ROLE_MAX;
      input.value = s.role ?? "";
      input.placeholder = t("messaging.rolePlaceholder");
      const commit = () => {
        const role = normalizeRole(input.value);
        if (role) s.role = role; else delete s.role;
        deps.save();
        deps.renderSidebar();
        close();
      };
      input.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); commit(); } };
      const actions = el("div", "actions");
      const cancel = el("button", "", t("common.cancel"));
      cancel.onclick = close;
      const saveBtn = el("button", "primary", t("common.save"));
      saveBtn.onclick = commit;
      actions.append(cancel, saveBtn);
      box.append(input, actions);
      setTimeout(() => input.focus());
    }, () => {});
  }

  function toggle(p: Project) {
    p.agentMessaging = !p.agentMessaging || undefined;
    deps.save();
    deps.renderSidebar();
    refreshOpen?.();
    if (p.agentMessaging) deps.toast(t("messaging.enabledToast"));
  }

  const titleOf = (id: string) => sessionById(id)?.title ?? short(id);

  /** What the session does in an exchange between agents, for its sidebar row. */
  function activity(sessionId: string): { kind: "waits" | "task" | "answer"; text: string; hint: string } | undefined {
    const s = sessionById(sessionId);
    if (!s || !deps.getState().projects.find(p => p.id === s.projectId)?.agentMessaging) return;
    const now = Date.now();
    const open = openRequests(log, sessionId, now, target => mayAnswer(target, now));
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
    const now = Date.now();
    return ids.some(id => pending.has(id) || delivering.has(id) || (agentDriven.has(id) && ACTIVE.has(deps.statusOf(id)))
      || awaiting(id, now));
  }

  /** The user's brake: messaging off, undelivered messages cancelled, agent-given turns interrupted. */
  function stop(p: Project) {
    const ids = new Set(deps.getState().sessions.filter(s => s.projectId === p.id).map(s => s.id));
    for (const m of log) if (ids.has(m.toId) && !m.read) { m.read = true; m.cancelled = true; }
    let interrupted = 0;
    for (const id of ids) {
      if (agentDriven.has(id) && INTERRUPTIBLE.has(deps.statusOf(id)) && deps.runtimes.get(id)?.running) {
        void write(id, "\x1b").catch(() => {});
        interrupted++;
      }
      pending.delete(id); deferred.delete(id); agentDriven.delete(id); deliveries.delete(id);
    }
    p.agentMessaging = undefined;
    deps.save();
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
      stopBtn.onclick = () => stop(p);
      const toggleBtn = el("button", "");
      toggleBtn.onclick = () => toggle(p);
      head.append(title, stopBtn, toggleBtn);
      const list = el("div", "messaging-list");
      const render = () => {
        toggleBtn.textContent = t(p.agentMessaging ? "messaging.disable" : "messaging.enable");
        stopBtn.hidden = !p.agentMessaging || !busy(p.id);
        const items = log.filter(m => m.projectId === p.id);
        if (!items.length) { list.replaceChildren(el("p", "note", t(p.agentMessaging ? "messaging.empty" : "messaging.off"))); return; }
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
        list.scrollTop = list.scrollHeight;
      };
      render();
      refreshOpen = render;
      const actions = el("div", "actions");
      const closeBtn = el("button", "primary", t("common.close"));
      closeBtn.onclick = close;
      actions.append(closeBtn);
      box.classList.add("messaging-modal");
      box.append(head, list, actions);
    }, () => { refreshOpen = undefined; });
  }

  return {
    onRequest,
    toggle,
    show,
    activity,
    busy,
    stop,
    editRole,
    count: (projectId: string) => log.filter(m => m.projectId === projectId).length,
    unseen: (sessionId: string) => unseen.get(sessionId) ?? 0,
    seen(sessionId: string) { if (unseen.delete(sessionId)) deps.renderSidebar(); },
    /** The user typed in a session: agents of its project may message each other again,
     *  and the session works for the user, not for an agent. */
    userInput(sessionId: string) {
      const projectId = sessionById(sessionId)?.projectId;
      if (projectId) unattended.delete(projectId);
      lastTyped.set(sessionId, Date.now());
      draft.add(sessionId);
      agentDriven.delete(sessionId);
      deliveries.delete(sessionId);
      answers.delete(sessionId);
    },
    turnStarted(sessionId: string) {
      const was = agentDriven.has(sessionId);
      const d = deliveries.get(sessionId);
      if (!agentDrivenAfterTurnStart(was, d, Date.now())) agentDriven.delete(sessionId);
      else if (d && !d.continues) agentDriven.set(sessionId, d.task);
      deliveries.delete(sessionId);
      draft.delete(sessionId);
      deferred.delete(sessionId);
    },
    /**
     * A finish that should not notify the user: the session did a task another agent gave it,
     * or it waits for an answer (then it notifies once the agents it waits for are done).
     */
    quietFinish(sessionId: string, next: Status): boolean {
      if (next !== "done") return false;
      const s = sessionById(sessionId);
      if (!s || !deps.getState().projects.find(p => p.id === s.projectId)?.agentMessaging) return false;
      if (agentDriven.has(sessionId)) return true;
      if (!awaiting(sessionId, Date.now())) return false;
      deferred.add(sessionId);
      schedule();
      return true;
    },
    /** A status changed: held notices and held finishes may go now. */
    statusChanged() { flush(); refreshOpen?.(); },
  };
}
