import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isTurnStart,
  normalizeRole,
  numberedName,
  copyProfile,
  deleteProfile,
  agentProfile,
  profileUsage,
  agentToolsState,
  diffLines,
  draftAfterInput,
  isUserKeyInput,
  appWheelSteps,
  fileOpenTarget,
  remoteChatSources,
  remoteSnapshot,
  renameSession,
  remoteMove,
  setSessionHidden,
  codexHooksFit,
  backgroundStatus,
  AGENT_INPUT_MODES_RESET,
  claudeStatusAfterInterrupt,
  droppedFilePaths,
  savePanePreset,
  applyPanePreset,
  createDiscovery,
  importConversation,
  normalizePaneSlots,
  assignPaneSlot,
  paneGeometry,
  paneWeights,
  resizePaneTracks,
  attentionEventKind,
  recordAttention,
  readAttention,
  observeSession,
  sessionDiagnostics,
  agentCommand,
  agentToolsPossible,
  withoutNoDaemon,
  archiveSession,
  busyAgents,
  interruptedAgents,
  linkEditorMode,
  railSessions,
  restoreSession,
  removeProjectState,
  recordSessionExit,
  shouldAutoResume,
  nextAttention,
  settingsDraft,
  emptyState,
  codexStatusAfter,
  codexPollEvents,
  findDirRefs,
  findFileRefs,
  hyperlinkTarget,
  formatTokens,
  moveProject,
  moveSession,
  sessionsOf,
  opensInSystem,
  orderedProjects,
  relativePath,
  pasteSequence,
  shouldRetrySubmit,
  submitDelayMs,
  SUBMIT_RETRY_DELAYS_MS,
  turnsObservable,
  copiedText,
  templatesFor,
  searchTemplates,
  DEFAULT_SETTINGS,
  folderName,
  matches,
  parseState,
  sessionByNumber,
  statusAfter,
  statusAfterBackgroundTasks,
  withBackgroundTasks,
  statusAfterSpawn,
  statusAfterStartupTimeout,
  type Session,
  type Status,
} from "./model.ts";

test("Codex usage-only polls cannot invent completion or notifications", () => {
  assert.deepEqual(codexPollEvents({ status: null, events: [] }), []);
  assert.deepEqual(codexPollEvents({ status: "task_started", events: [] }), ["task_started"]);
  assert.deepEqual(codexPollEvents({ status: "task_complete", events: ["task_started", "task_complete"] }), ["task_started", "task_complete"]);
});

test("Claude reports immediate permission requests and recovers after failed tools and API errors", () => {
  const ev = (event: string) => ({ deskSessionId: "s", event });
  assert.equal(statusAfter("working", ev("PermissionRequest")), "needs-you");
  assert.equal(statusAfter("needs-you", ev("PostToolUseFailure")), "working");
  assert.equal(statusAfter("working", ev("StopFailure")), "needs-you");
  assert.equal(statusAfter("needs-you", ev("UserPromptSubmit")), "working");
  assert.equal(statusAfter("working", ev("Stop")), "done");
});

test("file drops quote complete paths without sending a command or Enter", () => {
  assert.equal(droppedFilePaths(["C:\\My files\\žluťoučký.png", "C:\\O'Brien.txt"], "windows"), "'C:\\My files\\žluťoučký.png' 'C:\\O''Brien.txt' ");
  assert.equal(droppedFilePaths(["/tmp/a b.txt", "/tmp/O'Brien $(echo hi).txt"], "linux"), "'/tmp/a b.txt' '/tmp/O'\\''Brien $(echo hi).txt' ");
  assert.equal(droppedFilePaths(["/tmp/a"], "macos"), "'/tmp/a' ");
  for (const paths of [[], [""], ["/safe", "/bad\nname"], ["/bad\rname"], ["/bad\x1b[201~name"], ["/bad\x00name"], ["/bad\x7fname"]]) {
    assert.equal(droppedFilePaths(paths, "linux"), undefined);
  }
});

const ID = "0b8c5a8e-4f3c-4d2a-9b8e-1c2d3e4f5a6b";
test("confirmed OS shutdown preserves resume eligibility without disguising stopped processes", () => {
  const state = parseState(JSON.stringify({ projects: [{ id: "p", name: "P", path: "/p" }],
    sessions: [{ id: "s", projectId: "p", provider: "codex", title: "Test", agentSessionId: ID }] })).state;
  const s = state.sessions[0];
  recordSessionExit(state, s.id, 0x40010004, false);
  assert.equal(shouldAutoResume(s, true), false, "exit code alone does not prove shutdown");
  recordSessionExit(state, s.id, 0x40010004, false, true);
  assert.equal(s.stopped, true);
  assert.equal(shouldAutoResume(s, true), true);
  assert.equal(shouldAutoResume(s, false), false, "respect disabled auto-resume");
  const restored = parseState(JSON.stringify(state)).state.sessions[0];
  assert.equal(shouldAutoResume(restored, true), true);
  assert.equal(restored.agentSessionId, ID);
  recordSessionExit(state, s.id, 1, false);
  assert.equal(shouldAutoResume(s, true), false, "later ordinary exit clears recovery");
  recordSessionExit(state, s.id, 0, true, true);
  assert.equal(state.sessions.length, 0);
  assert.equal(shouldAutoResume(state.closedSessions[0], true), false, "explicit close wins over shutdown");
});
test("Claude waiting on its background tasks is not done until they finish", () => {
  assert.equal(withBackgroundTasks("done", 2), "background-task");
  assert.equal(withBackgroundTasks("done", 0), "done");
  assert.equal(withBackgroundTasks("needs-you", 1), "needs-you", "a question still needs the user");
  assert.equal(statusAfterBackgroundTasks("done", 1), "background-task", "a poll catches a Stop that came first");
  assert.equal(statusAfterBackgroundTasks("background-task", 0), "working", "Claude resumes to read the result");
  assert.equal(statusAfterBackgroundTasks("background-task", 1), undefined);
  assert.equal(statusAfterBackgroundTasks("working", 3), undefined, "running tasks do not interrupt a turn");
  assert.equal(attentionEventKind("working", "background-task", false), undefined, "no notification while waiting");
  assert.equal(attentionEventKind("working", "done", false), "done");
  assert.equal(statusAfter("background-task", { deskSessionId: "s", event: "Notification", notificationType: "idle_prompt" }), undefined);
});

test("closing the app interrupts only running agents mid-step and the mark survives restart", () => {
  const state = parseState(JSON.stringify({ projects: [{ id: "p", name: "P", path: "/p" }],
    sessions: ["work", "ask", "done", "bg", "shell", "stopped", "worker"].map(id => ({ id, projectId: "p", title: id,
      provider: id === "shell" ? "shell" : "claude", background: id === "worker" })) })).state;
  const status: Record<string, string> = { work: "working", ask: "needs-you", done: "done", bg: "background-task", shell: "working", stopped: "working", worker: "working" };
  const busy = busyAgents(state.sessions, id => status[id] as never, id => id !== "stopped");
  assert.deepEqual(busy.map(s => s.id), ["work", "ask", "bg"], "all warrant the quit warning");
  for (const s of interruptedAgents(state.sessions, id => status[id] as never, id => id !== "stopped")) s.interrupted = true;
  const restored = parseState(JSON.stringify(state)).state;
  assert.deepEqual(restored.sessions.filter(s => s.interrupted).map(s => s.id), ["work"], "an open question is not an interrupted step");
  archiveSession(restored, "work");
  assert.equal(restored.closedSessions[0].interrupted, false, "explicit close discards the mark");
});
test("saved layouts are independent snapshots and switching never changes session lifecycle", () => {
  const state = parseState(JSON.stringify({ projects: [{ id: "p", name: "P", path: "/p" }],
    sessions: ["a", "b"].map(id => ({ id, projectId: "p", title: id, provider: "shell", stopped: id === "b" })) })).state;
  state.ui.paneSlots = ["b", "a", null];
  state.ui.paneLayout = "columns";
  state.ui.paneSizes = { "columns-3": [0.2, 0.3, 0.5] };
  const sessions = JSON.stringify(state.sessions);
  assert.equal(savePanePreset(state, "web", "  Web  "), true);
  state.ui.paneSlots[0] = null;
  state.ui.paneSizes["columns-3"][0] = 0.8;
  assert.equal(state.savedLayouts[0].paneSlots[0], "b");
  assert.equal(state.savedLayouts[0].paneSizes["columns-3"][0], 0.2);
  assert.equal(applyPanePreset(state, "web"), true);
  assert.equal(state.ui.grid, true);
  assert.equal(state.ui.activeSessionId, "b");
  assert.deepEqual(state.ui.paneSlots, ["b", "a", null]);
  assert.deepEqual(state.ui.paneSizes["columns-3"], [0.2, 0.3, 0.5]);
  assert.equal(JSON.stringify(state.sessions), sessions);
  state.ui.paneSlots[0] = null;
  assert.equal(state.savedLayouts[0].paneSlots[0], "b");
  savePanePreset(state, "web", "Updated");
  assert.equal(state.savedLayouts.length, 1);
  assert.equal(state.savedLayouts[0].name, "Updated");
  assert.equal(state.savedLayouts[0].paneSlots[0], null);
  assert.equal(savePanePreset(state, "bad", "  "), false);
  assert.equal(applyPanePreset(state, "missing"), false);
  state.sessions = [];
  applyPanePreset(state, "web");
  assert.deepEqual(state.ui.paneSlots, [null, null, null]);
  assert.equal(state.ui.activeSessionId, undefined);
});

test("saved layouts survive restart, migrate older state, and validate damaged entries", () => {
  assert.deepEqual(parseState('{"ui":{"paneSlots":[null,null,null]}}').state.savedLayouts, []);
  const raw = { savedLayouts: [
    { id: "a", name: " Web ", paneLayout: "rows", paneSlots: ["gone", null, null], paneSizes: { "rows-3": [0.2, 0.3, 0.5], bad: [1] } },
    { id: "a", name: "Duplicate", paneLayout: "grid", paneSlots: [] },
    { id: "b", name: " ", paneLayout: "grid", paneSlots: [] },
    { id: "c", name: "Broken", paneLayout: "wrong", paneSlots: [] },
  ] };
  const { state, dropped } = parseState(JSON.stringify(raw));
  assert.equal(dropped, 3);
  assert.equal(state.savedLayouts.length, 1);
  assert.equal(state.savedLayouts[0].name, "Web");
  assert.deepEqual(state.savedLayouts[0].paneSlots, [null, null, null]);
  assert.deepEqual(state.savedLayouts[0].paneSizes, { "rows-3": [0.2, 0.3, 0.5] });
  assert.deepEqual(parseState(JSON.stringify(state)).state.savedLayouts, state.savedLayouts);
});
test("conversation import validates IDs, stays stopped, deduplicates and resumes all agents by ID", () => {
  for (const provider of ["claude", "codex", "antigravity"] as const) {
    const state = emptyState();
    state.projects = [{ id: "p", name: "Project", path: "/project" }];
    assert.equal(importConversation(state, "p", provider, "bad; command", "", "s", 1), "invalid");
    const result = importConversation(state, "p", provider, ` ${ID.toUpperCase()} `, "Existing", "s", 1);
    assert.notEqual(typeof result, "string");
    if (typeof result === "string") return;
    assert.equal(result.stopped, true);
    assert.equal(result.started, true);
    assert.equal(result.hasConversation, true);
    assert.equal(result.agentSessionId, ID);
    const command = agentCommand(result, state.settings, "windows", false)!;
    assert.ok(command.endsWith(ID));
    assert.ok(command.includes(provider === "antigravity" ? "--conversation " : "resume "));
    assert.equal(importConversation(state, "p", provider, ID, "Duplicate", "s2", 2), "duplicate");
    assert.equal(state.sessions.length, 1);
    const linked = importConversation(state, "p", provider, ID, "Ignored rename", "unused", 3, result.id);
    assert.equal(linked, result);
    assert.equal(result.title, "Existing");
    assert.equal(parseState(JSON.stringify(state)).state.sessions[0].agentSessionId, ID);
    assert.equal(importConversation(state, "p", provider, ID, "", "s3", 4, "missing"), "invalid");
  }
});
test("panel geometry supports rows, columns and a full-width third grid pane", () => {
  for (const count of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const columns = paneGeometry("columns", count);
    const rows = paneGeometry("rows", count);
    assert.equal(columns.columns, count);
    assert.equal(columns.rows, 1);
    assert.equal(rows.rows, count);
    assert.equal(rows.columns, 1);
    assert.equal(new Set(columns.cells.map(c => c.column)).size, count);
    assert.equal(new Set(rows.cells.map(c => c.row)).size, count);
  }
  assert.deepEqual(paneGeometry("grid", 3).cells, [
    { column: 1, row: 1, span: 1 }, { column: 3, row: 1, span: 1 }, { column: 1, row: 3, span: 3 },
  ]);
  assert.equal(paneGeometry("grid", 4).cells[3].column, 3);
});

test("resizing preserves adjacent total and other panes, with bounded nonzero sizes", () => {
  assert.deepEqual(resizePaneTracks([0.5, 0.5], 0, 0.7), [0.7, 0.30000000000000004]);
  const sizes = resizePaneTracks([0.25, 0.25, 0.25, 0.25], 1, 0.99);
  assert.equal(sizes[0], 0.25);
  assert.equal(sizes[3], 0.25);
  assert.ok(Math.abs(sizes[1] - 0.4) < 1e-9);
  assert.ok(Math.abs(sizes[2] - 0.1) < 1e-9);
  assert.deepEqual(resizePaneTracks([0.5, 0.5], 0, -1), [0.1, 0.9]);
  assert.deepEqual(paneWeights([NaN, 1], 2), [0.5, 0.5]);
  assert.deepEqual(paneWeights([0, 1], 2), [0.5, 0.5]);
  assert.deepEqual(paneWeights([1, 1, 1], 2), [0.5, 0.5]);
});

test("panel preferences migrate and round-trip without accepting invalid layouts or ratios", () => {
  const old = parseState('{"ui":{"grid":true}}').state;
  assert.equal(old.ui.paneLayout, "grid");
  assert.deepEqual(old.ui.paneSizes, {});
  old.ui.paneLayout = "rows";
  old.ui.paneSizes = { "rows-2": [0.7, 0.3], "grid-x": [0.4, 0.6] };
  assert.deepEqual(parseState(JSON.stringify(old)).state.ui, old.ui);
  const bad = parseState(JSON.stringify({ ui: { paneLayout: "bad", paneSizes: { arbitrary: [1, 2], "grid-x": [0, 1], "rows-4": [1, 1] } } })).state;
  assert.equal(bad.ui.paneLayout, "grid");
  assert.deepEqual(bad.ui.paneSizes, { "grid-x": [0.5, 0.5], "rows-4": [0.25, 0.25, 0.25, 0.25] });
});
test("attention history excludes readiness, snapshots and duplicate states but includes quick Codex turns", () => {
  for (const prev of ["starting", "untracked", "sleeping", "idle", "done"] as const) assert.equal(attentionEventKind(prev, "done", false), undefined);
  assert.equal(attentionEventKind("working", "done", true), undefined);
  assert.equal(attentionEventKind("working", "done", false), "done");
  assert.equal(attentionEventKind("working", "needs-you", false), "needs-you");
  assert.equal(attentionEventKind("needs-you", "needs-you", false), undefined);
  assert.equal(attentionEventKind("needs-you", "done", false), "done");
  let previous: import("./model.ts").Status = "done";
  const events = [];
  for (const event of ["task_started", "task_complete"]) {
    const next = codexStatusAfter(event)!;
    const kind = attentionEventKind(previous, next, false);
    if (kind) events.push(kind);
    previous = next;
  }
  assert.deepEqual(events, ["done"]);
});

test("attention history is bounded, metadata-only, persisted and readable after session removal", () => {
  const state = emptyState();
  state.projects.push({ id: "p", name: "Project", path: "/tmp/test" });
  const s: Session = { id: "s", projectId: "p", provider: "claude", title: "Task", createdAt: 1, lastUsedAt: 1 };
  for (let i = 0; i < 105; i++) recordAttention(state, s, "done", `n${i}`, i, false);
  assert.equal(state.notifications.length, 100);
  assert.equal(state.notifications[0].id, "n104");
  assert.equal(readAttention(state, "other"), false);
  assert.equal(readAttention(state, "s"), true);
  assert.equal(readAttention(state, "s"), false);
  recordAttention(state, { ...s, id: "second" }, "needs-you", "second", 106, false);
  const restored = parseState(JSON.stringify(state));
  assert.equal(restored.dropped, 0);
  assert.deepEqual(restored.state.notifications, state.notifications);
  assert.equal(readAttention(restored.state), true);
  const bad = { ...state.notifications[0], prompt: "must not persist", read: "false" };
  const parsed = parseState(JSON.stringify({ notifications: [bad, bad, { ...bad, id: "bad", at: 1e20 }] }));
  assert.equal(parsed.dropped, 2);
  assert.equal(parsed.state.notifications.length, 1);
  assert.equal(parsed.state.notifications[0].read, false);
  assert.equal("prompt" in parsed.state.notifications[0], false);
  assert.deepEqual(parseState('{"projects":[],"sessions":[]}').state.notifications, []);
});
test("diagnostics distinguish missing IDs, missing evidence, disabled hooks and stopped processes", () => {
  const codex = { provider: "codex" as const, agentSessionId: ID };
  assert.equal(sessionDiagnostics(codex, true, false).reason, "awaitingFile");
  assert.equal(sessionDiagnostics({ ...codex, agentSessionId: "invalid" }, true, true).reason, "missingId");
  const observation = observeSession(undefined, "task_complete", true, 100);
  assert.equal(sessionDiagnostics(codex, true, false, observation).reason, "receiving");
  assert.equal(sessionDiagnostics(codex, false, true, observation).reason, "stopped");
  for (const provider of ["claude", "antigravity"] as const) {
    assert.equal(sessionDiagnostics({ provider }, true, false).reason, "hooksUnavailable");
    assert.equal(sessionDiagnostics({ provider, agentSessionId: ID }, true, true).reason, "awaitingHook");
    assert.equal(sessionDiagnostics({ provider }, true, true, observation).method, "hooks");
  }
  assert.equal(sessionDiagnostics({ provider: "shell" }, true, false).reason, "shell");
  assert.equal(sessionDiagnostics({ provider: "shell" }, false, false).reason, "stopped");
  assert.equal(sessionDiagnostics(codex, true, true).recovery, "link");
  assert.equal(sessionDiagnostics(codex, false, true).recovery, "resume");
  assert.equal(sessionDiagnostics(codex, true, true, observation).recovery, undefined);
  const claude = { provider: "claude" as const, agentSessionId: ID };
  assert.equal(sessionDiagnostics(claude, true, true).recovery, "terminal");
  assert.equal(sessionDiagnostics(claude, true, false).recovery, "restartApp");
  const exited = observeSession(undefined, "SessionEnd", false, 200);
  assert.equal(sessionDiagnostics(claude, true, true, exited).reason, "agentExited");
  assert.equal(sessionDiagnostics(claude, true, true, exited).recovery, "terminal");
});

test("repeated snapshots do not invent fresh events or replace live receipt times", () => {
  const saved = observeSession(undefined, "task_complete", true, 100);
  assert.equal(observeSession(saved, "task_complete", true, 200), saved);
  const live = observeSession(saved, "task_complete", false, 300);
  assert.deepEqual(live, { event: "task_complete", snapshot: false, receivedAt: 300 });
  assert.equal(observeSession(live, "task_complete", true, 400), live);
  assert.deepEqual(observeSession(live, "task_started", true, 500), { event: "task_started", snapshot: true, receivedAt: 500 });
});
test("spawn completion preserves early agent events and missing readiness stays unknown", () => {
  for (const provider of ["claude", "codex", "antigravity"] as const) {
    const s = { provider, started: true, agentSessionId: ID };
    for (const status of ["done", "working", "needs-you", "agent-exited", "exited"] as const) {
      assert.equal(statusAfterSpawn(status, s, true), status);
      assert.equal(statusAfterStartupTimeout(status), status);
    }
    assert.equal(statusAfterSpawn("starting", s, true), "starting");
  }
  assert.equal(statusAfterStartupTimeout("starting"), "untracked");
  assert.equal(statusAfterSpawn("starting", { provider: "codex", started: true }, true), "untracked");
  assert.equal(statusAfterSpawn("starting", { provider: "codex", started: false }, true), "starting");
  assert.equal(statusAfterSpawn("starting", { provider: "claude" }, false), "untracked");
  assert.equal(statusAfterSpawn("starting", { provider: "shell" }, false), "running");
});

test("late Claude readiness recovers missing startup hook without clearing approval requests", () => {
  const idle = { deskSessionId: "s", event: "Notification", notificationType: "idle_prompt" };
  for (const status of ["starting", "untracked", "working"] as const) assert.equal(statusAfter(status, idle), "done");
  for (const status of ["needs-you", "agent-exited", "exited", "done"] as const) assert.equal(statusAfter(status, idle), undefined);
  assert.equal(statusAfter("untracked", { deskSessionId: "s", event: "UserPromptSubmit" }), "working");
});
test("default provider migrates safely and preserves every supported selection", () => {
  for (const provider of [undefined, "unknown", null, 42]) {
    assert.equal(parseState(JSON.stringify({ settings: { defaultProvider: provider } })).state.settings.defaultProvider, "claude");
  }
  for (const provider of ["claude", "codex", "antigravity", "shell"] as const) {
    const state = emptyState();
    state.settings.defaultProvider = provider;
    assert.equal(parseState(JSON.stringify(state)).state.settings.defaultProvider, provider);
  }
});
const session = (over: Partial<Session> = {}): Session => ({
  id: "s1",
  projectId: "p1",
  provider: "claude",
  title: "Úloha; rm -rf /",
  agentSessionId: ID,
  createdAt: 1,
  lastUsedAt: 1,
  ...over,
});

test("Ctrl+číslo ide podľa poradia v zozname, pripnuté projekty prvé, Ctrl+9 je posledná", () => {
  const st = parseState("{}").state;
  st.projects = [
    { id: "a", name: "a", path: "/a" },
    { id: "b", name: "b", path: "/b", pinned: true, collapsed: true },
  ];
  st.sessions = [
    session({ id: "a2", projectId: "a", createdAt: 2 }),
    session({ id: "a1", projectId: "a", createdAt: 1 }),
    session({ id: "b1", projectId: "b", createdAt: 3 }),
  ];
  assert.deepEqual([1, 2, 3, 4].map((n) => sessionByNumber(st, n)?.id), ["b1", "a2", "a1", undefined]);
  assert.equal(sessionByNumber(st, 9)?.id, "a1");
});

test("skrytá relácia sa uloží, Ctrl+číslo ju preskočí a z histórie sa vráti viditeľná", () => {
  const st = parseState("{}").state;
  st.projects = [{ id: "a", name: "a", path: "/a" }];
  st.sessions = [session({ id: "a1", projectId: "a", hidden: true }), session({ id: "a2", projectId: "a" })];
  const loaded = parseState(JSON.stringify(st)).state;
  assert.equal(loaded.sessions[0].hidden, true);
  assert.equal(sessionByNumber(loaded, 1)?.id, "a2");
  archiveSession(loaded, "a1");
  assert.equal(restoreSession(loaded, "a1")?.hidden, false);
});

test("zúžený panel: pripnuté projekty prvé, prázdne projekty bez bodiek, skrytá relácia len keď čaká", () => {
  const st = parseState("{}").state;
  st.projects = [{ id: "a", name: "a", path: "/a" }, { id: "b", name: "b", path: "/b", pinned: true }, { id: "c", name: "c", path: "/c" }];
  st.sessions = [
    session({ id: "a1", projectId: "a" }), session({ id: "a2", projectId: "a", hidden: true }),
    session({ id: "b1", projectId: "b" }), session({ id: "c1", projectId: "c", hidden: true }),
  ];
  const status = (id: string) => (id === "a2" ? "needs-you" : "done") as Status;
  assert.deepEqual(railSessions(st, status).map(g => [g.project.id, g.sessions.map(s => s.id)]), [["b", ["b1"]], ["a", ["a1", "a2"]]]);
  assert.equal(parseState(JSON.stringify({ ui: { sidebarAutoHide: true } })).state.ui.sidebarAutoHide, true);
  assert.equal(parseState(JSON.stringify({ ui: { sidebarAutoHide: "yes" } })).state.ui.sidebarAutoHide, false);
});

test("relácie sa presúvajú len v rámci svojho projektu", () => {
  const list = [
    session({ id: "a1", projectId: "a" }),
    session({ id: "b1", projectId: "b" }),
    session({ id: "a2", projectId: "a" }),
    session({ id: "a3", projectId: "a" }),
  ];
  const st = parseState("{}").state;
  st.sessions = moveSession(list, "a3", "a1", false);
  assert.deepEqual(sessionsOf(st, "a").map((s) => s.id), ["a3", "a1", "a2"]);
  assert.deepEqual(moveSession(list, "a1", "a2", true).filter((s) => s.projectId === "a").map((s) => s.id), ["a2", "a1", "a3"]);
  assert.equal(moveSession(list, "a1", "b1", true), list);
});

test("nový Claude dostane --session-id a odkaz na hook settings cez env", () => {
  const cmd = agentCommand(session(), DEFAULT_SETTINGS, "windows", true);
  assert.equal(cmd, `claude --dangerously-skip-permissions --session-id ${ID} --settings "$env:PROJECT_DESK_HOOK_SETTINGS"`);
});

test("Claude s konverzáciou sa obnoví cez --resume", () => {
  const cmd = agentCommand(session({ hasConversation: true }), DEFAULT_SETTINGS, "linux", true);
  assert.equal(cmd, `claude --dangerously-skip-permissions --resume ${ID} --settings "$PROJECT_DESK_HOOK_SETTINGS"`);
});

test("názov úlohy sa nikdy nedostane do príkazu", () => {
  for (const provider of ["claude", "codex"] as const) {
    const cmd = agentCommand(session({ provider }), DEFAULT_SETTINGS, "windows", true) ?? "";
    assert.ok(!cmd.includes("rm -rf"), cmd);
  }
});

test("nevalidné agentSessionId sa do príkazu nevloží", () => {
  const cmd = agentCommand(session({ agentSessionId: "x; calc" }), DEFAULT_SETTINGS, "windows", false);
  assert.equal(cmd, "claude --dangerously-skip-permissions");
});

test("Codex: prvý štart, pokračovanie v známej konverzácii, výber pri neznámej", () => {
  const bypass = "--dangerously-bypass-approvals-and-sandbox --no-daemon";
  const codex = (over: Partial<Session>) => agentCommand(session({ provider: "codex", ...over }), DEFAULT_SETTINGS, "windows", true);
  const hook = ' -c "$env:PROJECT_DESK_CODEX_HOOKS"';
  assert.equal(codex({ agentSessionId: undefined }), `codex ${bypass}${hook}`);
  assert.equal(codex({ started: true }), `codex resume ${bypass}${hook} ${ID}`);
  assert.equal(codex({ started: true, agentSessionId: "x; calc" }), `codex resume ${bypass}${hook}`);
  assert.equal(agentCommand(session({ provider: "shell" }), DEFAULT_SETTINGS, "windows", true), undefined);
  const unix = (over: Partial<Session>, hooks = true) => agentCommand(session({ provider: "codex", ...over }), DEFAULT_SETTINGS, "macos", hooks);
  assert.equal(unix({ agentSessionId: undefined }), `codex ${bypass} -c "$PROJECT_DESK_CODEX_HOOKS"`);
  assert.equal(unix({ started: true }), `codex resume ${bypass} -c "$PROJECT_DESK_CODEX_HOOKS" ${ID}`);
  assert.equal(unix({ started: true }, false), `codex resume ${bypass} ${ID}`);
  assert.equal(codexHooksFit("windows", "C:\\Users\\O'Brien\\app"), false);
  assert.equal(codexHooksFit("windows", "C:\\Users\\obrien\\app"), true);
  assert.equal(codexHooksFit("macos", "/Users/o'brien/app"), true);
});

test("staré predvolené Codex príkazy sa prepnú na bypass, vlastné ostanú", () => {
  const old = parseState(JSON.stringify({ settings: { codexCommand: "codex", codexResumeCommand: "codex resume" } })).state;
  assert.equal(old.settings.codexCommand, DEFAULT_SETTINGS.codexCommand);
  assert.equal(old.settings.codexResumeCommand, DEFAULT_SETTINGS.codexResumeCommand);
  const custom = parseState(JSON.stringify({ settings: { codexCommand: "codex -m o3" } })).state;
  assert.equal(custom.settings.codexCommand, "codex -m o3");
  const rev2 = parseState(JSON.stringify({ settingsRev: 2, settings: { codexCommand: "codex" } })).state;
  assert.equal(rev2.settings.codexCommand, "codex");
});

test("--no-daemon sa dá odobrať pre starší Codex bez zmeny zvyšku príkazu", () => {
  const hook = '-c "$env:PROJECT_DESK_CODEX_HOOKS"';
  assert.equal(withoutNoDaemon(`codex resume --x --no-daemon ${hook} ${ID}`), `codex resume --x ${hook} ${ID}`);
  assert.equal(withoutNoDaemon("codex --no-daemon"), "codex");
  assert.equal(withoutNoDaemon("codex --no-daemons --x=--no-daemon"), "codex --no-daemons --x=--no-daemon");
});

test("predvolené Codex príkazy z rev 2 obídu zdieľaný daemon, vlastné ostanú", () => {
  const bypass = "--dangerously-bypass-approvals-and-sandbox";
  const old = parseState(JSON.stringify({ settingsRev: 2, settings: { codexCommand: `codex ${bypass}`, codexResumeCommand: `codex resume ${bypass}` } })).state;
  assert.equal(old.settings.codexCommand, `codex ${bypass} --no-daemon`);
  assert.equal(old.settings.codexResumeCommand, `codex resume ${bypass} --no-daemon`);
  const custom = parseState(JSON.stringify({ settingsRev: 2, settings: { codexCommand: `codex ${bypass} -m o3` } })).state;
  assert.equal(custom.settings.codexCommand, `codex ${bypass} -m o3`);
  const current = parseState(JSON.stringify({ settingsRev: 3, settings: { codexCommand: `codex ${bypass}` } })).state;
  assert.equal(current.settings.codexCommand, `codex ${bypass}`);
});

test("starý príkaz editora sa prevedie na ID, nový výber ostane", () => {
  assert.equal(parseState(JSON.stringify({ settings: { editorCommand: "cursor" } })).state.settings.editorId, "cursor");
  assert.equal(parseState(JSON.stringify({ settings: { editorCommand: "code --new-window" } })).state.settings.editorId, "");
  const now = parseState(JSON.stringify({ settings: { editorCommand: "cursor", editorId: "custom" } })).state;
  assert.equal(now.settings.editorId, "custom");
  assert.equal(parseState("{}").state.settings.customEditorArgs, "%TARGET_PATH%");
});

test("jazyk: predvolene angličtina, neznámy jazyk sa zahodí", () => {
  assert.equal(parseState("{}").state.settings.language, "en");
  assert.equal(parseState(JSON.stringify({ settings: { language: "cs" } })).state.settings.language, "cs");
  assert.equal(parseState(JSON.stringify({ settings: { language: "de" } })).state.settings.language, "en");
});

test("stavy z hookov", () => {
  const ev = (event: string, notificationType?: string) => ({ deskSessionId: "s1", event, notificationType });
  assert.equal(statusAfter("idle", ev("UserPromptSubmit")), "working");
  assert.equal(statusAfter("working", ev("Notification", "permission_prompt")), "needs-you");
  assert.equal(statusAfter("needs-you", ev("PostToolUse")), "working");
  assert.equal(statusAfter("working", ev("Stop")), "done");
  assert.equal(statusAfter("done", ev("Notification", "idle_prompt")), undefined);
  assert.equal(statusAfter("working", ev("Notification", "auth_success")), undefined);
  // Agent na pozadí potrebuje vstup; hlavná relácia stojí a ostáva v svojom stave.
  assert.equal(statusAfter("done", ev("Notification", "agent_needs_input")), undefined);
  assert.equal(statusAfter("done", ev("SessionEnd")), "agent-exited");
});

test("parseState zahodí poškodené záznamy a relácie bez projektu", () => {
  const raw = JSON.stringify({
    projects: [{ id: "p1", name: "A", path: "C:\\a" }, { id: 5 }],
    sessions: [
      { id: "s1", projectId: "p1", provider: "claude", title: "x", agentSessionId: "zlé" },
      { id: "s2", projectId: "chýba", provider: "shell", title: "y" },
      { id: "s3", projectId: "p1", provider: "vim", title: "z" },
    ],
    settings: { claudeCommand: "claude", notifications: "áno" },
    ui: { sidebarWidth: 5000 },
  });
  const { state, dropped } = parseState(raw);
  assert.equal(state.projects.length, 1);
  assert.deepEqual(state.sessions.map((s) => s.id), ["s1"]);
  assert.equal(state.sessions[0].agentSessionId, undefined);
  assert.equal(dropped, 3);
  assert.equal(state.settings.claudeCommand, "claude");
  assert.equal(state.settings.notifications, true);
  assert.equal(state.ui.sidebarWidth, 640);
});

test("parseState zachová ručné označenie ako neprečítané", () => {
  const raw = JSON.stringify({
    projects: [{ id: "p1", name: "A", path: "C:\\a" }],
    sessions: [
      { id: "s1", projectId: "p1", provider: "shell", title: "x", markedUnread: true },
      { id: "s2", projectId: "p1", provider: "shell", title: "y", markedUnread: "áno" },
    ],
  });
  const { state } = parseState(raw);
  assert.deepEqual(state.sessions.map((s) => s.markedUnread), [true, undefined]);
});

test("parseState prežije nezmysel", () => {
  assert.equal(parseState("{").dropped, 1);
  assert.equal(parseState(null).state.projects.length, 0);
});

test("hľadanie podľa úlohy, projektu aj nástroja", () => {
  const s = session({ title: "Fix login" });
  const p = { id: "p1", name: "EffiOS", path: "C:\\x" };
  assert.ok(matches(s, p, "effi login"));
  assert.ok(matches(s, p, "claude"));
  assert.ok(!matches(s, p, "codex"));
});

test("folderName", () => {
  assert.equal(folderName("C:\\Users\\adria\\effistream-os\\"), "effistream-os");
  assert.equal(folderName("/home/a/proj"), "proj");
});

test("pripnuté projekty hore a presun medzi skupinami preberie pripnutie", () => {
  const ps = [
    { id: "a", name: "A", path: "a" },
    { id: "b", name: "B", path: "b", pinned: true },
    { id: "c", name: "C", path: "c" },
  ];
  assert.deepEqual(orderedProjects(ps).map((p) => p.id), ["b", "a", "c"]);
  const moved = moveProject(ps, "c", "b", false);
  assert.deepEqual(orderedProjects(moved).map((p) => p.id), ["c", "b", "a"]);
  assert.equal(moved.find((p) => p.id === "c")?.pinned, true);
  assert.deepEqual(moveProject(ps, "a", "c", true).map((p) => p.id), ["b", "c", "a"]);
});

test("Markdown z odkazu sa otvorí podľa nastavenia, ostatné súbory na úpravu", () => {
  const settings = parseState("{}").state.settings;
  assert.equal(settings.markdownOpen, "preview");
  assert.equal(linkEditorMode("/p/README.md", settings), "preview");
  assert.equal(linkEditorMode("C:\\p\\notes.MARKDOWN", settings), "preview");
  assert.equal(linkEditorMode("/p/main.ts", settings), "edit");
  assert.equal(linkEditorMode("/p/README.md", { markdownOpen: "edit" }), "edit");
  assert.equal(parseState(JSON.stringify({ settings: { markdownOpen: "split" } })).state.settings.markdownOpen, "preview");
  assert.equal(parseState(JSON.stringify({ settings: { markdownOpen: "edit" } })).state.settings.markdownOpen, "edit");
});

test("šablóny: projektové pred spoločnými, cudzí projekt nie", () => {
  const t = (id: string, name: string, projectId?: string) => ({ id, name, text: "", send: false, projectId });
  const list = templatesFor([t("1", "Review"), t("2", "Deploy", "p1"), t("3", "Iný", "p2"), t("4", "Audit")], "p1");
  assert.deepEqual(list.map((x) => x.id), ["2", "4", "1"]);
});

test("template search matches name or text without case and keeps all for a blank query", () => {
  const tpl = (id: string, name: string, text: string) => ({ id, name, text, send: false });
  const all = [tpl("1", "Review", "Check the diff"), tpl("2", "Deploy", "npm run RELEASE")];
  assert.deepEqual(searchTemplates(all, "  ").map(x => x.id), ["1", "2"]);
  assert.deepEqual(searchTemplates(all, "release").map(x => x.id), ["2"]);
  assert.deepEqual(searchTemplates(all, " REVIEW ").map(x => x.id), ["1"]);
  assert.deepEqual(searchTemplates(all, "missing"), []);
});

test("vloženie šablóny je jeden paste a nedá sa z neho utiecť", () => {
  assert.equal(pasteSequence("a\nb"), "\x1b[200~a\rb\x1b[201~");
  assert.equal(pasteSequence("x\x1b[201~; calc"), "\x1b[200~x; calc\x1b[201~");
});

test("Enter po vloženom texte čaká dlhšie pri agentoch, ktorí text čítajú pomaly", () => {
  assert.equal(submitDelayMs("claude", "x".repeat(5000)), 150);
  assert.equal(submitDelayMs("shell", "ls"), 150);
  assert.equal(submitDelayMs("codex", "x".repeat(100)), 600);
  assert.equal(submitDelayMs("antigravity", "x".repeat(10_000)), 3000);
  assert.ok(SUBMIT_RETRY_DELAYS_MS.length > 0);
});

test("Enter sa zopakuje, len kým pomalý agent nezačal ťah a nikto nepísal", () => {
  const idle = { status: "untracked" as const, agentSessionId: "a" };
  const ok = { typed: false, observable: true };
  assert.equal(shouldRetrySubmit("codex", idle, idle, ok), true);
  assert.equal(shouldRetrySubmit("claude", idle, idle, ok), false, "Claude prečíta paste naraz");
  assert.equal(shouldRetrySubmit("codex", idle, { ...idle, status: "working" }, ok), false, "ťah začal");
  assert.equal(shouldRetrySubmit("codex", idle, { ...idle, status: "needs-you" }, ok), false, "Enter by potvrdil otázku");
  assert.equal(shouldRetrySubmit("codex", { status: "starting" }, { status: "starting", agentSessionId: "a" }, ok), false,
    "hook nového Codexu oznámil konverzáciu: prvý prompt začal");
  assert.equal(shouldRetrySubmit("codex", { ...idle, status: "working" }, { ...idle, status: "done" }, ok), false,
    "pracujúci agent text len zaradil, odoslanie sa rozpoznať nedá");
  assert.equal(shouldRetrySubmit("codex", idle, idle, { ...ok, typed: true }), false, "Enter by odoslal rozpísaný text");
  assert.equal(shouldRetrySubmit("codex", idle, idle, { ...ok, observable: false }), false, "bez sledovania stavu naslepo nie");
});

test("draft length follows typing, deleting and sending, and gives up on cursor moves", () => {
  assert.equal(draftAfterInput(0, "abc"), 3);
  assert.equal(draftAfterInput(3, "\x7f\x7f\x7f"), 0);
  assert.equal(draftAfterInput(0, "\x7f"), 0, "never below 0");
  // Enter may leave the text in the input (backslash Enter, a completion); a turn start clears it.
  assert.equal(draftAfterInput(2, "\r"), Infinity, "Enter does not always send the prompt");
  assert.equal(draftAfterInput(0, "\r"), 0);
  assert.equal(draftAfterInput(0, "x\\\r"), Infinity, "backslash Enter is a newline in Claude Code");
  assert.equal(draftAfterInput(5, "\x03"), 0, "Ctrl+C clears the input of an idle agent");
  assert.equal(draftAfterInput(Infinity, "\x03"), 0);
  assert.equal(draftAfterInput(5, "\x03", "turn"), Infinity, "while a turn runs Ctrl+C only interrupts it");
  assert.equal(draftAfterInput(0, "\x03", "turn"), 0);
  // While the agent waits on a dialog or runs an approved tool: text counts, keys that lower or clear it do not.
  assert.equal(draftAfterInput(0, "abc", "dialog"), 3);
  assert.equal(draftAfterInput(3, "\x7f\x7f\x7f", "dialog"), 3, "Backspace may answer the dialog");
  assert.equal(draftAfterInput(3, "\r", "dialog"), Infinity, "Enter may accept a completion and lengthen the prompt");
  assert.equal(draftAfterInput(0, "\r", "dialog"), 0, "Enter that answers the dialog over an empty prompt");
  assert.equal(draftAfterInput(3, "\x03", "dialog"), 3);
  assert.equal(draftAfterInput(0, "\x1b[200~hi\x1b[201~\x1b\r", "dialog"), 3);
  assert.equal(draftAfterInput(2, "\x1b[D", "dialog"), Infinity);
  assert.equal(draftAfterInput(0, "\x1b[D", "dialog"), 0);
  assert.equal(draftAfterInput(2, "\x1b[D"), Infinity, "after a cursor move Backspace may delete nothing");
  assert.equal(draftAfterInput(0, "\x1b[A"), 0, "navigation alone starts no draft");
  assert.equal(draftAfterInput(Infinity, "\x7f"), Infinity);
  assert.equal(draftAfterInput(2, "\x1b[I"), 2, "focus report");
  assert.equal(draftAfterInput(0, "\x1b[200~hello\x1b[201~"), 5);
  assert.equal(draftAfterInput(1, "\x1b\r"), 2, "Shift+Enter is a newline in the prompt");
  assert.equal(draftAfterInput(0, "ab\x7f"), 1, "one chunk, several keys");
  // More editing keys whose effect is unknown, and input that is no key at all.
  for (const key of ["\x1b[1;5D", "\x1bOH", "\x1b[3~", "\x1b[1~", "\x1b\x7f", "\t", "\x15", "\x17", "\x0b", "\x19", "\x1bb"]) {
    assert.equal(draftAfterInput(1, key), Infinity, JSON.stringify(key));
    assert.equal(draftAfterInput(0, key), 0, JSON.stringify(key));
  }
  for (const reply of ["\x1b[O", "\x1b[<0;10;5M", "\x1b[M !!", "\x1b[5~", "\x1b", "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\", "\x1bP>|xterm.js(6.0.0)\x1b\\", "\x1b[?1;2c"]) {
    assert.equal(draftAfterInput(2, reply), 2, JSON.stringify(reply));
    assert.equal(draftAfterInput(0, reply), 0, JSON.stringify(reply));
  }
  assert.equal(draftAfterInput(0, "\x1b[200~\x1b[201~"), 1, "a paste counts at least one character");
  assert.equal(draftAfterInput(0, "\n"), 1, "Ctrl+J is a newline");
  assert.equal(draftAfterInput(0, "😀é"), 2);
});

test("keys the user pressed are told apart from terminal replies", () => {
  for (const key of ["a", "\x1b[200~x\x1b[201~", "\x7f", "\b", "\r", "\x03", "\t", "\x15", "\x1b", "\x1b\r", "\x1b\x7f", "\x1bb",
    "\x1b[A", "\x1b[1;5D", "\x1bOH", "\x1bOP", "\x1b[3~", "\x1b[5~", "\x1b[Z", "\x1b[Ia"]) {
    assert.equal(isUserKeyInput(key), true, JSON.stringify(key));
  }
  for (const reply of ["", "\x1b[I", "\x1b[O", "\x1b[<0;10;5M", "\x1b[<0;10;5m", "\x1b[M !!", "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\",
    "\x1b]10;rgb:ffff/ffff/ffff\x07", "\x1bP>|xterm.js(6.0.0)\x1b\\", "\x1b_Gi=1;OK\x1b\\", "\x1b[12;5R", "\x1b[?1;2c", "\x1b[>0;276;0c",
    "\x1b[0n", "\x1b[?2004;1$y", "\x1b[8;24;80t", "\x1b[I\x1b[O"]) {
    assert.equal(isUserKeyInput(reply), false, JSON.stringify(reply));
  }
});

test("a notice may repeat Enter for Claude too, under the same conditions", () => {
  const done = { status: "done" as const, agentSessionId: "a" };
  const ok = { typed: false, observable: true };
  assert.equal(shouldRetrySubmit("claude", done, done, { ...ok, anyProvider: true }), true);
  assert.equal(shouldRetrySubmit("claude", done, done, ok), false, "templates and phone prompts keep one Enter");
  assert.equal(shouldRetrySubmit("claude", done, done, { ...ok, anyProvider: true, typed: true }), false, "Enter would send the user's text");
  assert.equal(shouldRetrySubmit("claude", done, { ...done, status: "working" }, { ...ok, anyProvider: true }), false, "the turn started");
});

test("začiatok ťahu Desk vidí cez hooky alebo známy session súbor Codexu", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(turnsObservable({ provider: "codex", agentSessionId: id }, false), true);
  assert.equal(turnsObservable({ provider: "codex" }, true), true);
  assert.equal(turnsObservable({ provider: "codex" }, false), false);
  assert.equal(turnsObservable({ provider: "antigravity" }, false), false);
  assert.equal(turnsObservable({ provider: "shell" }, true), false);
});

test("kopírovanie z terminálu odstráni spoločné odsadenie a medzery na konci, štruktúru nechá", () => {
  // Výber začína za „⏺ “ v odpovedi Claude Code, ďalšie riadky majú jeho dve medzery odsadenia.
  assert.equal(copiedText("Čau Kubo,   \n  druhý riadok\n\n  1. krok\n     pokračovanie", 2),
    "Čau Kubo,\ndruhý riadok\n\n1. krok\n   pokračovanie");
  // Celé riadky bloku kódu: vnútorné odsadenie zostane.
  assert.equal(copiedText("    def f():\n        return 1"), "def f():\n    return 1");
  // Riadok s menším odsadením než prvý nesmie prísť o text.
  assert.equal(copiedText("  ⏺ odpoveď\n    pokračuje"), "⏺ odpoveď\n  pokračuje");
  assert.equal(copiedText("a\n   \nb"), "a\n\nb");
  assert.equal(copiedText("   "), "");
});

test("kopírovanie spojí riadky zalomené na šírku terminálu, zámerné konce riadkov nechá", () => {
  const cols = 40;
  // Šírka 40, výber začína za „⏺ “: „which“ by sa do prvého riadku už nezmestilo.
  const reply = [
    "This paragraph is long enough that the",
    "  agent wraps it at the terminal width,",
    "  which is forty columns here.",
    "",
    "  Short line.",
    "  Another short line.",
  ].join("\n");
  assert.equal(copiedText(reply, 2, cols),
    "This paragraph is long enough that the agent wraps it at the terminal width, which is forty columns here.\n\nShort line.\nAnother short line.");
  // Odrážky: pokračovanie pod textom sa spojí, ďalšia odrážka zostane na novom riadku.
  const list = [
    "  1. Download the package from the release",
    "     page and keep it in Downloads.",
    "  2. Install it with pacman and start the",
    "  app without the variable.",
  ].join("\n");
  assert.equal(copiedText(list, 0, 44),
    "1. Download the package from the release page and keep it in Downloads.\n2. Install it with pacman and start the\napp without the variable.");
  // Riadky tabuľky ani kód začínajúci symbolom sa nespájajú; bez šírky sa nespája nič.
  assert.equal(copiedText("│ a long table cell that reaches the edge │\n│ next │", 0, 44), "│ a long table cell that reaches the edge │\n│ next │");
  assert.equal(copiedText("This paragraph is long enough that the\nagent wraps it.", 0), "This paragraph is long enough that the\nagent wraps it.");
  // Kód blízko okraja vyzerá ako zalomená veta, preto bežné kopírovanie (bez šírky) riadky nespája.
  const code = `message = "${"x".repeat(64)}"\nprint(message)`;
  assert.equal(copiedText(code, 0), code);
});

test("cesty k súborom v texte terminálu", () => {
  const refs = (s: string) => findFileRefs(s).map((r) => [r.path, r.line ?? null, s.slice(r.index, r.index + r.length)]);
  assert.deepEqual(refs("Upravil som src/main.ts:120 a README.md."), [
    ["src/main.ts", 120, "src/main.ts:120"],
    ["README.md", null, "README.md"],
  ]);
  assert.deepEqual(refs("chyba v C:\\p\\lib.rs:12:5"), [["C:\\p\\lib.rs", 12, "C:\\p\\lib.rs:12:5"]]);
  assert.deepEqual(refs("src\\x.ts(40,2): error"), [["src\\x.ts", 40, "src\\x.ts(40,2)"]]);
  assert.deepEqual(refs("pozri https://example.com/a/b.html"), []);
  assert.deepEqual(refs("hotovo: out/finálne.mp4"), [["out/finálne.mp4", null, "out/finálne.mp4"]]);
});

test("súbory začínajúce bodkou (.env, .gitignore) sú odkazy celé", () => {
  const refs = (s: string, root?: string) => findFileRefs(s, root).map((r) => [r.path, r.line ?? null]);
  assert.deepEqual(refs("Otvor súbor `C:\\Users\\a\\shop\\.env` (napríklad v Notepade)"), [["C:\\Users\\a\\shop\\.env", null]]);
  assert.deepEqual(refs("notepad C:\\Users\\a\\shop\\.env"), [["C:\\Users\\a\\shop\\.env", null]]);
  assert.deepEqual(refs("uprav .env, src/.env.local a .gitignore."), [
    [".env", null],
    ["src/.env.local", null],
    [".gitignore", null],
  ]);
  assert.deepEqual(refs("config/.eslintrc.json:4"), [["config/.eslintrc.json", 4]]);
  // Nie časť dlhšieho slova a nie číslo.
  assert.deepEqual(refs("trvalo to .5s alebo ..."), []);
  const root = "C:\\Users\\a\\my shop";
  assert.deepEqual(refs("Otvor C:\\Users\\a\\my shop\\.env a C:\\Users\\a\\my shop\\.gitignore", root), [
    ["C:\\Users\\a\\my shop\\.env", null],
    ["C:\\Users\\a\\my shop\\.gitignore", null],
  ]);
});

test("absolútne cesty s medzerami pod koreňom projektu", () => {
  const root = "C:\\Users\\a\\new-project video";
  const refs = (s: string) => findFileRefs(s, root).map((r) => [r.path, r.line ?? null]);
  assert.deepEqual(refs("Uložené do C:\\Users\\a\\new-project video\\out\\final.mp4."), [
    ["C:\\Users\\a\\new-project video\\out\\final.mp4", null],
  ]);
  assert.deepEqual(refs("pozri C:/Users/a/new-project video/out/finálne video.mp4 a src/x.ts:3"), [
    ["C:/Users/a/new-project video/out/finálne video.mp4", null],
    ["src/x.ts", 3],
  ]);
  assert.deepEqual(refs("chyba c:\\users\\a\\new-project video\\src\\app.ts:12:4"), [
    ["c:\\users\\a\\new-project video\\src\\app.ts", 12],
  ]);
  // Bez prípony nejde o súbor; zvyšok riadku sa nepridá.
  assert.deepEqual(refs("adresár C:\\Users\\a\\new-project video\\out je prázdny"), []);
  assert.deepEqual(findFileRefs("x /p/a b.md", "/p").map((r) => r.path), ["/p/a b.md"]);
});

test("cesty k priečinkom v texte terminálu", () => {
  const dirs = (s: string) => findDirRefs(s).map(group => group.map(r => r.path));
  assert.deepEqual(dirs("Uložené do C:\\Users\\a\\out."), [["C:\\Users\\a\\out"]]);
  assert.deepEqual(dirs("pozri /tmp/build/ a src/components"), [["/tmp/build/"], ["src/components"]]);
  // Medzery: najprv najdlhší variant, potom kratšie.
  assert.deepEqual(dirs("v C:\\Users\\a\\My Projects\\x je to"), [[
    "C:\\Users\\a\\My Projects\\x je to", "C:\\Users\\a\\My Projects\\x je", "C:\\Users\\a\\My Projects\\x", "C:\\Users\\a\\My",
  ]]);
  // Slová bez oddeľovača ani URL nie sú priečinky.
  assert.deepEqual(dirs("hotovo, pozri https://example.com/a/b"), []);
  assert.deepEqual(dirs("ide o .. a / ."), []);
  const [ref] = findDirRefs("x D:/data/out!")[0];
  assert.equal("x D:/data/out!".slice(ref.index, ref.index + ref.length), "D:/data/out");
});

test("formátovanie tokenov", () => {
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1234), "1,2k");
  assert.equal(formatTokens(86751), "87k");
  assert.equal(formatTokens(1_004_572), "1,0M");
});

test("udalosti Codexu", () => {
  assert.equal(codexStatusAfter("turn_aborted"), "done");
  assert.equal(codexStatusAfter("turn_started"), "working");
  assert.equal(codexStatusAfter("turn_complete"), "done");
  assert.equal(statusAfter("starting", { deskSessionId: "s", event: "SessionStart" }), "done");
  assert.equal(codexStatusAfter("task_started"), "working");
  assert.equal(codexStatusAfter("task_complete"), "done");
  assert.equal(codexStatusAfter("token_count"), undefined);
});

test("parseState načíta šablóny a zahodí tie k neexistujúcemu projektu", () => {
  const raw = JSON.stringify({
    projects: [{ id: "p1", name: "A", path: "a", pinned: true }],
    templates: [
      { id: "t1", name: "Review", text: "sprav review", send: true, projectId: "p1" },
      { id: "t2", name: "Spoločná", text: "x" },
      { id: "t3", name: "Sirota", text: "x", projectId: "zmazaný" },
    ],
  });
  const { state, dropped } = parseState(raw);
  assert.deepEqual(state.templates.map((t) => t.id), ["t1", "t2"]);
  assert.equal(state.templates[0].send, true);
  assert.equal(state.projects[0].pinned, true);
  assert.equal(dropped, 1);
});

test("opensInSystem podľa prípony z nastavení", () => {
  const list = "html, .PDF  svg";
  assert.equal(opensInSystem("C:/web/index.HTML", list), true);
  assert.equal(opensInSystem("/tmp/report.pdf", list), true);
  assert.equal(opensInSystem("src/main.ts", list), false);
  assert.equal(opensInSystem("html", list), false);
  assert.equal(opensInSystem("/a/.svg", list), false);
  assert.equal(opensInSystem("x.html", DEFAULT_SETTINGS.systemOpenExts), true);
});

test("relativePath len pre súbory vnútri projektu", () => {
  assert.equal(relativePath("C:\\Users\\a\\web", "C:\\Users\\a\\web\\src\\index.html"), "src/index.html");
  assert.equal(relativePath("/home/a/web/", "/home/a/web/a.ts"), "a.ts");
  assert.equal(relativePath("/home/a/web", "/home/a/website/a.ts"), undefined);
  assert.equal(relativePath("/home/a/web", "/etc/passwd"), undefined);
});


function lifecycleState() {
  const state = emptyState();
  state.projects = [{ id: "p1", name: "Project", path: "/test" }];
  state.sessions = [session({ hasConversation: true, started: true })];
  state.ui.activeSessionId = "s1";
  state.ui.pinnedSessionIds = ["s1"];
  return state;
}

test("unexpected exit retains conversation metadata and produces a resume command after reload", () => {
  const state = lifecycleState();
  recordSessionExit(state, "s1", 7, false);
  assert.equal(state.closedSessions.length, 0);
  const reloaded = parseState(JSON.stringify(state)).state;
  assert.equal(reloaded.sessions[0].exitCode, 7);
  assert.equal(reloaded.sessions[0].stopped, true);
  assert.match(agentCommand(reloaded.sessions[0], reloaded.settings, "windows", false)!, new RegExp(`--resume ${ID}`));
});

test("explicit close archives, removes grid pin and restores the same conversation once", () => {
  const state = lifecycleState();
  recordSessionExit(state, "s1", 0, true);
  assert.equal(state.sessions.length, 0);
  assert.deepEqual(state.ui.pinnedSessionIds, []);
  assert.equal(state.ui.activeSessionId, undefined);
  const reloaded = parseState(JSON.stringify(state)).state;
  const restored = restoreSession(reloaded, "s1")!;
  assert.equal(restored.agentSessionId, ID);
  assert.equal(reloaded.closedSessions.length, 0);
  assert.equal(restoreSession(reloaded, "s1"), undefined);
  assert.equal(reloaded.sessions.length, 1);
});

test("closed history is bounded and cannot restore sessions from removed projects", () => {
  const state = lifecycleState();
  state.sessions = Array.from({ length: 25 }, (_, i) => session({ id: String(i) }));
  for (const s of [...state.sessions]) archiveSession(state, s.id);
  assert.equal(state.closedSessions.length, 20);
  assert.equal(state.closedSessions[0].id, "24");
  state.projects = [];
  assert.equal(restoreSession(state, "24"), undefined);
  assert.deepEqual(parseState(JSON.stringify(state)).state.closedSessions, []);
});

test("old state migrates and grid pins are deduplicated and checked against active sessions", () => {
  const state = lifecycleState();
  const parsed = parseState(JSON.stringify({ ...state, ui: { grid: true, pinnedSessionIds: ["missing", "s1", "s1"] } })).state;
  assert.deepEqual(parsed.ui.pinnedSessionIds, ["s1"]);
  assert.deepEqual(parseState('{"projects":[],"sessions":[]}').state.closedSessions, []);
  assert.deepEqual(parseState('{"projects":[],"sessions":[]}').state.ui.pinnedSessionIds, []);
});

test("attention navigation wraps and skips working sessions", () => {
  const sessions = [session({ id: "a" }), session({ id: "b" }), session({ id: "c" })];
  const statuses = new Map<string, import("./model.ts").Status>([["a", "needs-you"], ["b", "working"], ["c", "done"]]);
  assert.equal(nextAttention(sessions, statuses, "a"), "c");
  assert.equal(nextAttention(sessions, statuses, "c"), "a");
  assert.equal(nextAttention(sessions, new Map()), undefined);
});

test("invalid editor leaves every setting unchanged; valid settings commit as a new object", () => {
  const before = { ...DEFAULT_SETTINGS };
  const current = { ...before };
  assert.equal(settingsDraft(current, { shell: "changed", claudeCommand: "changed" }, "missing editor"), "missing editor");
  assert.deepEqual(current, before);
  const draft = settingsDraft(current, { shell: "changed" }, { editorId: "code" });
  assert.equal(typeof draft, "object");
  if (typeof draft === "string") assert.fail(draft);
  assert.equal(draft.shell, "changed");
  assert.equal(draft.editorId, "code");
  assert.deepEqual(current, before);
});


test("Antigravity resumes only a validated conversation and survives state/history round trips", () => {
  const fresh = session({ provider: "antigravity", agentSessionId: undefined });
  assert.equal(agentCommand(fresh, DEFAULT_SETTINGS, "windows", true), "agy");
  assert.equal(agentCommand({ ...fresh, started: true, agentSessionId: "bad; command" }, DEFAULT_SETTINGS, "linux", true), "agy");
  const st = emptyState();
  st.projects = [{ id: "p1", name: "project", path: "/project" }];
  st.sessions = [{ ...fresh, agentSessionId: ID }];
  archiveSession(st, fresh.id);
  const loaded = parseState(JSON.stringify(st)).state;
  const restored = restoreSession(loaded, fresh.id)!;
  assert.equal(restored.provider, "antigravity");
  assert.equal(agentCommand(restored, { ...DEFAULT_SETTINGS, antigravityCommand: "agy --model custom" }, "linux", true),
    `agy --model custom --conversation ${ID}`);
  assert.equal(parseState('{"settings":{"claudeCommand":"custom"}}').state.settings.antigravityCommand, "agy");
});

test("Antigravity hooks distinguish questions, activity and background work", () => {
  const ev = { deskSessionId: "s1", provider: "antigravity" as const, event: "SessionStart" };
  assert.equal(statusAfter("starting", ev), "done");
  assert.equal(statusAfter("idle", { ...ev, event: "PreInvocation" }), "working");
  for (const toolName of ["ask_permission", "ask_question"]) {
    assert.equal(statusAfter("working", { ...ev, event: "PreToolUse", toolName }), "needs-you");
  }
  assert.equal(statusAfter("working", { ...ev, event: "PreToolUse", toolName: "run_command" }), "working");
  assert.equal(statusAfter("needs-you", { ...ev, event: "PostToolUse" }), "working");
  assert.equal(statusAfter("working", { ...ev, event: "Stop", fullyIdle: false }), "working");
  assert.equal(statusAfter("working", { ...ev, event: "Stop", fullyIdle: true }), "done");
  assert.equal(statusAfter("working", { ...ev, event: "PostInvocation" }), undefined);
});


test("overlapping launches in one directory remain ambiguous after one closes", async () => {
  const d = createDiscovery();
  d.add("a", "/project");
  d.add("b", "/project");
  d.add("c", "/other");
  d.delete("b");
  const visited: string[] = [];
  await d.run(async (id) => { visited.push(id); });
  assert.deepEqual(visited, ["c"]);
});

test("slow discovery cannot overlap or apply after removal, replacement, or a competing launch", async () => {
  for (const change of ["remove", "replace", "compete"] as const) {
    const d = createDiscovery();
    d.add("a", "/project");
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let applied = false;
    const first = d.run(async (_, current) => { await wait; applied = current(); });
    await d.run(async () => { assert.fail("overlapping lookup"); });
    if (change === "remove") d.delete("a");
    if (change === "replace") d.add("a", "/project");
    if (change === "compete") d.add("b", "/project");
    release();
    await first;
    assert.equal(applied, false, change);
  }
});

test("lookup errors release the lock for a later retry", async () => {
  let now = 0;
  const d = createDiscovery(() => now);
  d.add("a", "/project");
  await assert.rejects(d.run(async () => { throw new Error("failed"); }));
  let applied = false;
  await d.run(async (_, current) => { applied = current(); });
  assert.equal(applied, false);
  now = 3000;
  await d.run(async (_, current) => { applied = current(); });
  assert.equal(applied, true);
});


test("fixed panel slots preserve holes, validate ids and never auto-fill", () => {
  const available = new Set(["a", "b", "c"]);
  assert.deepEqual(normalizePaneSlots(["a", null, "b", "c", "extra"], available), ["a", null, "b", "c", null]);
  assert.deepEqual(normalizePaneSlots(["a", "a", "missing", 123], available), ["a", null, null, null]);
  assert.deepEqual(normalizePaneSlots([], available), [null, null]);
  assert.deepEqual(assignPaneSlot(["a", null, "b"], 1, "c"), ["a", "c", "b"]);
  assert.deepEqual(assignPaneSlot(["a", null, "b"], 1, "b"), ["a", null, "b"]);
  assert.deepEqual(assignPaneSlot(["a", "b"], -1, "c"), ["a", "b"]);
});

test("panel assignments persist and old pins migrate without filling other sessions", () => {
  const state = emptyState();
  state.projects = [{ id: "p", name: "Test", path: "/test" }];
  state.sessions = ["a", "b", "c"].map(id => ({ id, projectId: "p", provider: "shell", title: id, createdAt: 1, lastUsedAt: 1 }));
  state.ui.paneSlots = ["a", null, "b"];
  assert.deepEqual(parseState(JSON.stringify(state)).state.ui.paneSlots, ["a", null, "b"]);
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.ui.paneSlots;
  legacy.ui.pinnedSessionIds = ["b", "a"];
  legacy.ui.activeSessionId = "b";
  assert.deepEqual(parseState(JSON.stringify(legacy)).state.ui.paneSlots, ["b", "a"]);
  state.sessions = state.sessions.filter(s => s.id !== "a");
  assert.deepEqual(parseState(JSON.stringify(state)).state.ui.paneSlots, [null, null, "b"]);
});


test("five to eight grid panels fill two rows without overlap and retain resize preferences", () => {
  for (const count of [5, 6, 7, 8]) {
    const g = paneGeometry("grid", count);
    assert.equal(g.columns, Math.ceil(count / 2));
    assert.equal(g.rows, 2);
    const occupied = new Set<string>();
    for (const c of g.cells) {
      for (let x = c.column; x < c.column + c.span; x += 2) {
        const key = `${x}:${c.row}`;
        assert.ok(!occupied.has(key));
        occupied.add(key);
      }
    }
    assert.equal(occupied.size, g.columns * 2);
    assert.equal(g.cells.at(-1)!.span, count % 2 ? 3 : 1);
    const state = emptyState();
    state.ui.paneSizes[g.xKey] = Array.from({ length: g.columns }, () => 1 / g.columns);
    state.ui.paneSizes[`columns-${count}`] = resizePaneTracks(Array.from({ length: count }, () => 1 / count), 0, 0.1);
    const restored = parseState(JSON.stringify(state)).state.ui.paneSizes;
    assert.deepEqual(Object.keys(restored), Object.keys(state.ui.paneSizes));
    for (const [key, weights] of Object.entries(state.ui.paneSizes)) {
      assert.equal(restored[key].length, weights.length);
      weights.forEach((w, i) => assert.ok(Math.abs(restored[key][i] - w) < 1e-12));
    }
  }
  const ids = Array.from({length: 9}, (_, i) => String(i));
  assert.deepEqual(normalizePaneSlots(ids, new Set(ids)), ids.slice(0, 8));
  const state = emptyState();
  state.projects = [{id: "p", name: "P", path: "/test"}];
  state.sessions = ids.map(id => ({id, projectId: "p", title: id, provider: "shell", createdAt: 1, lastUsedAt: 1}));
  state.ui.paneSlots = ids.slice(0, 8);
  assert.deepEqual(parseState(JSON.stringify(state)).state.ui.paneSlots, ids.slice(0, 8));
});


test("discovery backs off misses, caps delay, resets on restart and removes completed lookups", async () => {
  let now = 0;
  const d = createDiscovery(() => now);
  d.add("a", "/a");
  let calls = 0;
  const miss = async () => { calls++; };
  for (const delay of [3000, 6000, 12000, 24000, 30000, 30000]) {
    await d.run(miss);
    const count = calls;
    now += delay - 1;
    await d.run(miss);
    assert.equal(calls, count);
    now++;
  }
  assert.equal(calls, 6);
  d.add("a", "/a");
  await d.run(miss);
  assert.equal(calls, 7, "restart bypasses old deadline");
  d.add("b", "/b");
  await d.run(async id => { assert.equal(id, "b"); d.delete(id); });
  now += 30000;
  await d.run(async id => { assert.equal(id, "a"); d.delete(id); });
  await d.run(async () => assert.fail("completed entries must be removed"));
});

test("a slow stale lookup cannot postpone a replacement session", async () => {
  const d = createDiscovery(() => 0);
  d.add("a", "/a");
  let release!: () => void;
  const first = d.run(async () => new Promise<void>(resolve => { release = resolve; }));
  d.add("a", "/a");
  release();
  await first;
  let calls = 0;
  await d.run(async () => { calls++; });
  assert.equal(calls, 1);
});

import { ACTION_DEFAULTS, bindingFor, bindingFromEvent, shortcutAction, shortcutConflict, parseShortcuts, validBinding } from './model.ts';

test('shortcuts preserve defaults, custom bindings and explicit disabling through persistence', () => {
  assert.equal(bindingFor('palette', {}, true), 'Mod+Shift+P');
  assert.equal(shortcutConflict(ACTION_DEFAULTS, true), undefined);
  assert.equal(shortcutConflict({}, false), undefined);
  const state = emptyState();
  state.settings.shortcuts = { switch: 'Mod+Shift+K', palette: '' };
  const loaded = parseState(JSON.stringify(state)).state;
  assert.deepEqual(loaded.settings.shortcuts, state.settings.shortcuts);
  assert.equal(bindingFor('palette', loaded.settings.shortcuts, true), '');
  assert.equal(bindingFor('grid', loaded.settings.shortcuts, true), 'Mod+G');
  assert.deepEqual(parseState('{"settings":{"shortcuts":null}}').state.settings.shortcuts, {});
  assert.deepEqual(parseShortcuts({ grid: 'Mod+Shift+P' }), {});
  assert.deepEqual(parseShortcuts({ palette: 'Mod+C', unknown: 'Mod+J' }), {});
  assert.deepEqual(parseShortcuts({ grid: 'Mod+K', switch: 'Mod+G' }), { switch: 'Mod+G', grid: 'Mod+K' });
});

test('switch and grid leave bare Ctrl+K/G to the terminal outside macOS', () => {
  assert.equal(bindingFor('switch', {}, true), 'Mod+K');
  assert.equal(bindingFor('switch', {}, false), 'Mod+Shift+K');
  assert.equal(bindingFor('grid', {}, false), 'Mod+Shift+G');
  assert.equal(bindingFor('switch', { switch: 'Mod+K' }, false), 'Mod+K');
  // A binding taken from either platform's default pins the other default, so neither platform collides.
  assert.deepEqual(parseShortcuts({ palette: 'Mod+Shift+K' }), { palette: 'Mod+Shift+K', switch: 'Mod+K' });
  assert.deepEqual(parseShortcuts({ templates: 'Mod+G' }), { templates: 'Mod+G', grid: 'Mod+Shift+G' });
});

test('shortcut dispatch uses Cmd on macOS, Ctrl elsewhere, handles localized digits and protects terminal input', () => {
  const event = { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
  const mac = { ...event, ctrlKey: false, metaKey: true };
  assert.equal(shortcutAction(mac, {}, true), 'switch');
  assert.equal(shortcutAction(event, {}, true), undefined);
  assert.equal(shortcutAction(event, {}, false), undefined);
  assert.equal(shortcutAction(mac, {}, false), undefined);
  assert.equal(shortcutAction({ ...event, shiftKey: true }, {}, false), 'switch');
  assert.equal(shortcutAction({ ...event, key: 'g', code: 'KeyG' }, {}, false), undefined);
  assert.equal(shortcutAction(mac, { switch: '' }, true), undefined);
  assert.equal(shortcutAction(mac, { switch: 'Mod+J' }, true), undefined);
  assert.equal(shortcutAction({ ...event, key: 'j' }, { switch: 'Mod+J' }, false), 'switch');
  assert.equal(shortcutAction({ ...event, key: '+', code: 'Digit1' }, {}, false), 'session1');
  assert.equal(shortcutAction({ ...event, key: '1', code: 'Numpad1' }, {}, false), 'session1');
  for (const extra of [{ ctrlKey: false }, { isComposing: true }, { altKey: true }, { metaKey: true }, { getModifierState: () => true }])
    assert.equal(bindingFromEvent({ ...event, ...extra }, false), undefined);
  for (const key of ['c', 'v', 'x', 'w', 'q', 'z', 'Escape', 'Tab', 'Dead', 'Process'])
    assert.equal(bindingFromEvent({ ...event, key }, false), undefined);
  assert.equal(validBinding('Mod+Shift+F12'), true);
  assert.equal(validBinding('Mod+F13'), false);
  assert.equal(validBinding('Shift+K'), false);
});

import { normalizeFontSize } from './model.ts';
test('terminal font size migrates, persists and stays finite within bounds', () => {
  assert.equal(parseState('{}').state.settings.fontSize, 13);
  for (const [value, expected] of [[null, 13], ['18', 13], [7, 8], [99, 32], [16.6, 17], [18, 18]]) {
    assert.equal(parseState(JSON.stringify({ settings: { fontSize: value } })).state.settings.fontSize, expected);
  }
  assert.equal(normalizeFontSize(NaN), 13);
  assert.equal(normalizeFontSize(Infinity), 13);
  const state = emptyState(); state.settings.fontSize = 21;
  assert.equal(parseState(JSON.stringify(state)).state.settings.fontSize, 21);
});
test('font shortcuts support symbols, numpad and remapping without stealing localized session digits', () => {
  const e = { key: '+', code: 'Equal', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true };
  for (const code of ['Equal', 'NumpadAdd', 'BracketRight'])
    assert.equal(shortcutAction({ ...e, code }, {}, false), 'fontIncrease');
  assert.equal(shortcutAction({ ...e, key: '=', shiftKey: false }, {}, false), 'fontIncrease');
  assert.equal(shortcutAction({ ...e, key: '-', code: 'Minus', shiftKey: false }, {}, false), 'fontDecrease');
  assert.equal(shortcutAction({ ...e, key: 'Subtract', code: 'NumpadSubtract' }, {}, false), 'fontDecrease');
  assert.equal(shortcutAction({ ...e, key: '0', code: 'Digit0', shiftKey: false }, {}, false), 'fontReset');
  assert.equal(shortcutAction({ ...e, code: 'Digit1', shiftKey: false }, {}, false), 'session1');
  assert.equal(shortcutAction(e, { fontIncrease: '' }, false), undefined);
  assert.equal(shortcutAction(e, { fontIncrease: 'Mod+J' }, false), undefined);
  assert.equal(shortcutAction({ ...e, altKey: true }, {}, false), undefined);
  assert.equal(validBinding('Mod+Shift+Plus'), false);
  assert.deepEqual(parseShortcuts({ palette: 'Mod+0' }), { palette: 'Mod+0', fontReset: '' });
});


test("background mode is opt-in and preserves only explicitly marked Claude sessions", () => {
  const state = emptyState();
  assert.equal(state.settings.claudeBackground, false);
  state.settings.claudeBackground = true;
  state.projects.push({ id: "p", name: "Test", path: "/test" });
  state.sessions.push(...["claude", "codex"].map((provider, i) => ({ id: String(i), projectId: "p", provider: provider as "claude" | "codex", title: provider, background: true, createdAt: 1, lastUsedAt: 1 })));
  const restored = parseState(JSON.stringify(state)).state;
  assert.equal(restored.settings.claudeBackground, true);
  assert.equal(restored.sessions[0].background, true);
  assert.equal(restored.sessions[1].background, false);
  assert.equal(importConversation(restored, "p", "claude", "11111111-1111-4111-8111-111111111111", "other", "new", 1, "0"), "invalid");
  delete state.sessions[0].background;
  assert.equal(parseState(JSON.stringify(state)).state.sessions[0].background, false);
});

test("background reconnect status does not claim unknown workers are done", () => {
  assert.equal(backgroundStatus("working"), "working");
  assert.equal(backgroundStatus("needs_input"), "needs-you");
  assert.equal(backgroundStatus("idle"), "done");
  assert.equal(backgroundStatus("completed"), "done");
  assert.equal(backgroundStatus("failed"), "agent-exited");
  assert.equal(backgroundStatus("future-state"), "untracked");
});


import { textFileFormat } from "./model.ts";
test("text editor preserves BOM and line endings without silently normalizing mixed files", () => {
  assert.deepEqual(textFileFormat("\uFEFFa\r\nb\r\n"), { bom: "\uFEFF", separator: "\r\n", text: "a\nb\n" });
  assert.deepEqual(textFileFormat("hello\n"), { bom: "", separator: "\n", text: "hello\n" });
  assert.equal(textFileFormat("a\r\nb\n"), undefined);
  assert.equal(textFileFormat("a\0"), undefined);
  assert.equal(textFileFormat("a\rb"), undefined);
});


test("editor preferences migrate independently of the external editor and survive reload", () => {
  const old = parseState(JSON.stringify({ settings: { editorId: "cursor" } })).state;
  assert.equal(old.settings.fileEditor, "builtin");
  assert.equal(old.settings.editorId, "cursor");
  assert.equal(old.settings.editorFontSize, 13);
  assert.equal(old.settings.editorWordWrap, false);
  Object.assign(old.settings, { fileEditor: "external", editorFontSize: 18, editorWordWrap: true });
  assert.deepEqual(parseState(JSON.stringify(old)).state.settings, old.settings);
  const invalid = parseState(JSON.stringify({ settings: { fileEditor: "unknown", editorFontSize: 999, editorWordWrap: "yes" } })).state.settings;
  assert.equal(invalid.fileEditor, "builtin");
  assert.equal(invalid.editorFontSize, 32);
  assert.equal(invalid.editorWordWrap, false);
});

test("file links use preferred editor with system-extension precedence", () => {
  const settings = emptyState().settings;
  assert.equal(fileOpenTarget("/project/main.ts", settings), "builtin");
  settings.fileEditor = "external";
  assert.equal(fileOpenTarget("/project/main.ts", settings), "external");
  assert.equal(fileOpenTarget("/project/photo.PNG", settings), "system");
  settings.systemOpenExts = "";
  assert.equal(fileOpenTarget("/project/photo.PNG", settings), "external");
});

test("remote settings default off", () => {
  const { state } = parseState(null);
  assert.equal(state.settings.remoteAccess, false);
  assert.equal(state.settings.remotePort, 47615);
  assert.equal(state.settings.remoteAddress, "");
});

test("remote port out of range falls back", () => {
  for (const port of [70000, 80, 1.5]) {
    const { state } = parseState(JSON.stringify({ settings: { remotePort: port } }));
    assert.equal(state.settings.remotePort, 47615);
  }
  assert.equal(parseState(JSON.stringify({ settings: { remotePort: 50000 } })).state.settings.remotePort, 50000);
});

function remoteFixture() {
  const mk = (id: string, projectId: string, hidden = false) => ({
    id, projectId, provider: "claude" as const, title: id, agentSessionId: "11111111-1111-4111-8111-111111111111", exitCode: 3, hidden, createdAt: 1, lastUsedAt: 1,
  });
  return parseState(JSON.stringify({
    projects: [{ id: "p1", name: "A", path: "/a" }, { id: "p2", name: "B", path: "/b", pinned: true }],
    sessions: [mk("s1", "p1"), mk("s2", "p2", true), mk("s3", "p2")],
  })).state;
}

test("remoteSnapshot marks hidden sessions and omits conversation data", () => {
  const snap = remoteSnapshot(remoteFixture(), () => "idle", (id) => id === "s1", (id) => id === "s1");
  assert.deepEqual(snap.sessions.map((s) => s.id), ["s2", "s3", "s1"]);
  assert.deepEqual(snap.sessions.map((s) => s.hidden), [true, false, false]);
  assert.deepEqual(Object.keys(snap.sessions[0]).sort(), ["canPause", "chat", "hidden", "id", "projectId", "provider", "running", "status", "title"]);
  assert.equal(snap.sessions[1].chat, true);
  assert.equal(snap.sessions[2].running, true);
  assert.equal(snap.sessions[2].canPause, true);
  assert.equal(snap.sessions[1].canPause, false);
  assert.equal(snap.sessions[1].running, false);
});

test("remoteChatSources maps agent sessions, hidden too, to their conversation", () => {
  const state = remoteFixture();
  state.sessions.push({ ...state.sessions[0], id: "sh", provider: "shell" });
  assert.deepEqual(remoteChatSources(state), {
    s1: { provider: "claude", agentId: "11111111-1111-4111-8111-111111111111" },
    s2: { provider: "claude", agentId: "11111111-1111-4111-8111-111111111111" },
    s3: { provider: "claude", agentId: "11111111-1111-4111-8111-111111111111" },
  });
});

test("remoteSnapshot lists closed sessions of existing projects, metadata only", () => {
  const state = remoteFixture();
  archiveSession(state, "s1");
  state.closedSessions.push({ ...state.closedSessions[0], id: "gone", projectId: "missing" });
  const snap = remoteSnapshot(state, () => "idle", () => false, () => false);
  assert.deepEqual(snap.closed, [{ id: "s1", projectId: "p1", title: "s1", provider: "claude" }]);
  assert.deepEqual(snap.sessions.map((s) => s.id), ["s2", "s3"]);
});

test("renameSession trims and ignores empty or unchanged titles", () => {
  const state = remoteFixture();
  assert.equal(renameSession(state, "s1", "  Oprava  "), true);
  assert.equal(state.sessions.find((s) => s.id === "s1")!.title, "Oprava");
  assert.equal(renameSession(state, "s1", "   "), false);
  assert.equal(renameSession(state, "s1", "Oprava"), false);
  assert.equal(renameSession(state, "missing", "x"), false);
  assert.equal(state.sessions.find((s) => s.id === "s1")!.title, "Oprava");
});

test("remoteMove project follows desktop pin rules", () => {
  const state = remoteFixture();
  assert.equal(remoteMove(state, "project", "p1", "p2", false), true);
  assert.deepEqual(orderedProjects(state.projects).map((p) => p.id), ["p1", "p2"]);
  assert.equal(state.projects.find((p) => p.id === "p1")!.pinned, true);
  assert.equal(remoteMove(state, "project", "missing", "p2", false), false);
});

test("remoteMove session stays inside its project", () => {
  const state = remoteFixture();
  assert.equal(remoteMove(state, "session", "s3", "s2", false), true);
  assert.deepEqual(sessionsOf(state, "p2").map((s) => s.id), ["s3", "s2"]);
  assert.equal(remoteMove(state, "session", "s1", "s2", true), false);
  assert.deepEqual(state.sessions.map((s) => s.id), ["s1", "s3", "s2"]);
});

test("setSessionHidden reports only real changes", () => {
  const state = remoteFixture();
  assert.equal(setSessionHidden(state, "s1", true), true);
  assert.equal(state.sessions.find((s) => s.id === "s1")!.hidden, true);
  assert.equal(setSessionHidden(state, "s1", true), false);
  assert.equal(setSessionHidden(state, "missing", true), false);
});

test("remoteSnapshot keeps pinned projects first", () => {
  const snap = remoteSnapshot(remoteFixture(), () => "idle", () => false, () => false);
  assert.deepEqual(snap.projects, [{ id: "p2", name: "B" }, { id: "p1", name: "A" }]);
});

test("app-owned scrolling moves three lines per mouse notch and keeps trackpad deltas fine", () => {
  assert.equal(appWheelSteps(0, 0), 0);
  assert.equal(appWheelSteps(100, 0), 3);
  assert.equal(appWheelSteps(-100, 0), 3);
  assert.equal(appWheelSteps(200, 0), 6);
  assert.equal(appWheelSteps(4, 0), 1);
  assert.equal(appWheelSteps(-3, 1), 3);
  assert.equal(appWheelSteps(1, 2), 10);
  assert.equal(appWheelSteps(5000, 0), 10);
});

import { isTypedInput, restartableForUpdate } from "./model.ts";

test("typed input is text or a paste, not keys, Enter or terminal replies", () => {
  for (const data of ["a", "ahoj", "č", "\x1b[200~pasted\x1b[201~"]) assert.equal(isTypedInput(data), true, JSON.stringify(data));
  for (const data of ["\r", "\x7f", "\x03", "\x1b", "\x1b[A", "\x1b[I", "\x1b[O", "\x1b[<0;10;5M", "\x1b[?1;2c"]) {
    assert.equal(isTypedInput(data), false, JSON.stringify(data));
  }
});

test("only idle, unwatched, resumable foreground agents restart for an update", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const calm = { typed: false, unread: false, watched: false };
  const claude = { provider: "claude" as const, started: true, agentSessionId: id };
  assert.equal(restartableForUpdate(claude, "idle", calm), true);
  assert.equal(restartableForUpdate(claude, "done", calm), true);
  for (const status of ["working", "needs-you", "background-task", "starting", "untracked", "running", "exited"] as const) {
    assert.equal(restartableForUpdate(claude, status, calm), false, status);
  }
  assert.equal(restartableForUpdate(claude, "done", { ...calm, unread: true }), false);
  assert.equal(restartableForUpdate({ ...claude, markedUnread: true }, "done", calm), false);
  assert.equal(restartableForUpdate(claude, "idle", { ...calm, typed: true }), false);
  assert.equal(restartableForUpdate(claude, "idle", { ...calm, watched: true }), false);
  assert.equal(restartableForUpdate({ ...claude, background: true }, "idle", calm), false);
  for (const provider of ["shell", "antigravity"] as const) assert.equal(restartableForUpdate({ ...claude, provider }, "idle", calm), false);
  assert.equal(restartableForUpdate({ provider: "codex", started: true, agentSessionId: id }, "idle", calm), true);
  assert.equal(restartableForUpdate({ provider: "codex", started: true }, "idle", calm), false);
});

test("restarting on agent updates is on by default and a saved opt-out survives loading", () => {
  assert.equal(parseState(JSON.stringify({ settings: {} })).state.settings.restartOnAgentUpdate, true);
  assert.equal(parseState(JSON.stringify({ settings: { restartOnAgentUpdate: false } })).state.settings.restartOnAgentUpdate, false);
});

import { dropOnPane, monoFontStack, paneDropSide, normalizeScrollback, normalizeTheme } from "./model.ts";

test("paneDropSide picks the nearest edge, the middle third replaces", () => {
  assert.equal(paneDropSide(0.1, 0.5), "left");
  assert.equal(paneDropSide(0.9, 0.5), "right");
  assert.equal(paneDropSide(0.5, 0.05), "top");
  assert.equal(paneDropSide(0.5, 0.95), "bottom");
  assert.equal(paneDropSide(0.5, 0.5), "center");
});

test("dropOnPane splits next to the target in the dropped direction", () => {
  assert.deepEqual(dropOnPane(["a"], "grid", "b", "a", "left"), { paneLayout: "columns", paneSlots: ["b", "a"] });
  assert.deepEqual(dropOnPane(["a"], "grid", "b", "a", "bottom"), { paneLayout: "rows", paneSlots: ["a", "b"] });
  assert.deepEqual(dropOnPane(["a", "b"], "columns", "c", "a", "right"), { paneLayout: "columns", paneSlots: ["a", "c", "b"] });
  assert.deepEqual(dropOnPane(["a", "b"], "columns", "c", "b", "top"), { paneLayout: "grid", paneSlots: ["a", "c", "b"] });
  // Viditeľná relácia sa presunie, nezdvojí.
  assert.deepEqual(dropOnPane(["a", "b", "c"], "columns", "c", "a", "left"), { paneLayout: "columns", paneSlots: ["c", "a", "b"] });
});

test("dropOnPane replaces or swaps in the middle and refuses impossible drops", () => {
  assert.deepEqual(dropOnPane(["a", "b"], "rows", "c", "a", "center"), { paneLayout: "rows", paneSlots: ["c", "b"] });
  assert.deepEqual(dropOnPane(["a", "b"], "rows", "b", "a", "center"), { paneLayout: "rows", paneSlots: ["b", "a"] });
  assert.equal(dropOnPane(["a"], "grid", "a", "a", "left"), null);
  assert.equal(dropOnPane(["a"], "grid", "b", "x", "left"), null);
  assert.equal(dropOnPane(["1", "2", "3", "4", "5", "6", "7", "8"], "grid", "9", "1", "left"), null);
});

test("monospace font uses SF Mono on macOS and never a bare WebKit monospace first", () => {
  assert.match(monoFontStack(true), /^ui-monospace,/);
  assert.match(monoFontStack(false), /^"Cascadia Mono",/);
  for (const mac of [true, false]) assert.match(monoFontStack(mac), /, monospace$/);
});

test("scrollback and theme settings are clamped to known values", () => {
  assert.equal(normalizeScrollback(0), 0);
  assert.equal(normalizeScrollback(-5), 0);
  assert.equal(normalizeScrollback(1e9), 100_000);
  assert.equal(normalizeScrollback("x"), 5000);
  assert.equal(normalizeTheme("nord"), "nord");
  assert.equal(normalizeTheme("neon"), "dark");
});

test("removing a project drops its data and never leaves the active session dangling", () => {
  const state = parseState(JSON.stringify({
    projects: [{ id: "p1", name: "One", path: "/1" }, { id: "p2", name: "Two", path: "/2" }],
    sessions: [
      { id: "a", projectId: "p1", title: "a", provider: "shell", createdAt: 1 },
      { id: "b", projectId: "p2", title: "b", provider: "shell", createdAt: 2 },
      { id: "c", projectId: "p2", title: "c", provider: "shell", createdAt: 3 },
    ],
    templates: [{ id: "t1", name: "T", text: "x", projectId: "p1" }, { id: "t2", name: "G", text: "y" }],
  })).state;
  state.ui.activeSessionId = "a";
  state.ui.pinnedSessionIds = ["a", "b"];
  state.ui.paneSlots = ["a", null, "b"];
  savePanePreset(state, "l1", "Layout");
  state.savedLayouts[0].projectId = "p1";
  assert.deepEqual(removeProjectState(state, "p1"), ["a"]);
  assert.deepEqual(state.projects.map(p => p.id), ["p2"]);
  assert.deepEqual(state.sessions.map(s => s.id), ["b", "c"]);
  assert.deepEqual(state.ui.pinnedSessionIds, ["b"]);
  assert.deepEqual(state.ui.paneSlots, [null, null, "b"]);
  assert.deepEqual(state.templates.map(t => t.id), ["t2"]);
  assert.equal(state.savedLayouts.length, 0);
  assert.equal(state.ui.activeSessionId, "b", "a visible pane wins over the most recent session");
  state.ui.paneSlots = [null, null, null];
  state.ui.activeSessionId = "b";
  removeProjectState(state, "p2");
  assert.equal(state.ui.activeSessionId, undefined);
});

test("an active session ID without a session is dropped on load", () => {
  const raw = { projects: [{ id: "p", name: "P", path: "/p" }], sessions: [{ id: "a", projectId: "p", title: "a", provider: "shell" }] };
  assert.equal(parseState(JSON.stringify({ ...raw, ui: { activeSessionId: "gone" } })).state.ui.activeSessionId, undefined);
  assert.equal(parseState(JSON.stringify({ ...raw, ui: { activeSessionId: "a" } })).state.ui.activeSessionId, "a");
});

test("OSC 8 hyperlinks open web pages and local files only", () => {
  assert.deepEqual(hyperlinkTarget("https://github.com/a/b/pull/1"), { url: "https://github.com/a/b/pull/1" });
  assert.deepEqual(hyperlinkTarget("file:///Users/me/app/src/main.ts#L42"), { path: "/Users/me/app/src/main.ts", line: 42 });
  assert.deepEqual(hyperlinkTarget("file://localhost/tmp/a%20b.txt"), { path: "/tmp/a b.txt" });
  assert.deepEqual(hyperlinkTarget("file:///C:/work/x.rs"), { path: "C:/work/x.rs" });
  assert.equal(hyperlinkTarget("file://otherhost/etc/passwd"), undefined);
  assert.equal(hyperlinkTarget("file:////evil/share/x.txt"), undefined);
  assert.equal(hyperlinkTarget("file:///%5C%5Cevil%5Cshare%5Cx.txt"), undefined);
  assert.equal(hyperlinkTarget("file:///C:%5Cwork%5Cx.rs"), undefined);
  assert.equal(hyperlinkTarget("javascript:alert(1)"), undefined);
  assert.equal(hyperlinkTarget("vscode://file/x"), undefined);
  assert.equal(hyperlinkTarget("not a url"), undefined);
  assert.deepEqual(hyperlinkTarget("https://example.com/docs."), { url: "https://example.com/docs" });
  assert.deepEqual(hyperlinkTarget("https://example.com/a?q=1),"), { url: "https://example.com/a?q=1)" });
  assert.deepEqual(hyperlinkTarget("file:///tmp/x.ts#L7."), { path: "/tmp/x.ts", line: 7 });
});

import { MAX_PUSH_SUBSCRIPTIONS, upsertPushSubscription } from "./model.ts";

test("parseState keeps the push key and only valid subscriptions", () => {
  const vapid = { publicKey: "BPk", privateJwk: { kty: "EC", crv: "P-256", d: "x" } };
  const good = { endpoint: "https://web.push.apple.com/a", p256dh: "BC", auth: "AA" };
  const { state } = parseState(JSON.stringify({ push: { vapid, subscriptions: [good, { endpoint: "http://x", p256dh: "a", auth: "b" }, { endpoint: "https://x" }, 7] } }));
  assert.deepEqual(state.push, { vapid, subscriptions: [good] });
  assert.equal(parseState(JSON.stringify({ push: { vapid: { publicKey: "" } } })).state.push, undefined);
});

test("upsertPushSubscription replaces by endpoint and keeps the newest", () => {
  const sub = (n: number, auth = "a") => ({ endpoint: `https://fcm.googleapis.com/${n}`, p256dh: "p", auth });
  assert.deepEqual(upsertPushSubscription([sub(1), sub(2)], sub(1, "new")), [sub(2), sub(1, "new")]);
  const many = Array.from({ length: MAX_PUSH_SUBSCRIPTIONS }, (_, i) => sub(i));
  const next = upsertPushSubscription(many, sub(99));
  assert.equal(next.length, MAX_PUSH_SUBSCRIPTIONS);
  assert.deepEqual(next.at(-1), sub(99));
  assert.equal(next[0]!.endpoint, sub(1).endpoint);
});

test("a turn starts when the agent starts working, not when it resumes after a permission prompt", () => {
  assert.equal(isTurnStart("idle", "working"), true);
  assert.equal(isTurnStart("done", "working"), true);
  assert.equal(isTurnStart("starting", "working"), true);
  assert.equal(isTurnStart("needs-you", "working"), false);
  assert.equal(isTurnStart("working", "working"), false);
  assert.equal(isTurnStart("working", "done"), false);
});

test("diffLines keeps hunks and changed lines and drops file headers", () => {
  const patch = "diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n keep\n-one\n+two\n\\ No newline at end of file\n";
  assert.deepEqual(diffLines(patch).map(l => [l.kind, l.text]), [
    ["hunk", "@@ -1,2 +1,2 @@"], ["context", " keep"], ["del", "-one"], ["add", "+two"], ["note", "\\ No newline at end of file"],
  ]);
  assert.deepEqual(diffLines("diff --git a/x b/x\nBinary files a/x and b/x differ\n"), [{ kind: "note", text: "Binary files a/x and b/x differ" }]);
  assert.deepEqual(diffLines(""), []);
});

test("Git tools are off by default and a worktree project keeps its flag", () => {
  const { state } = parseState(JSON.stringify({ projects: [{ id: "p", name: "x", path: "/x", worktree: true }, { id: "q", name: "y", path: "/y" }],
    settings: { changesPanel: true } }));
  assert.equal(state.projects[0]!.worktree, true);
  assert.equal("worktree" in state.projects[1]!, false);
  assert.deepEqual([state.settings.changesPanel, state.settings.turnChanges, state.settings.worktrees], [true, false, false]);
});

test("agent exit reset turns off mouse and focus reporting only", () => {
  for (const mode of ["1000", "1002", "1003", "1004", "1006", "1015"]) assert.ok(AGENT_INPUT_MODES_RESET.includes(`\x1b[?${mode}l`));
  assert.ok(!AGENT_INPUT_MODES_RESET.includes("2004"), "bracketed paste belongs to the shell");
  assert.ok(!AGENT_INPUT_MODES_RESET.includes("h"));
});

test("an interrupt recorded in Claude's session file ends a running turn", () => {
  assert.equal(claudeStatusAfterInterrupt("working", ["interrupted"]), "done");
  assert.equal(claudeStatusAfterInterrupt("needs-you", ["interrupted"]), "done");
  assert.equal(claudeStatusAfterInterrupt("done", ["interrupted"]), undefined);
  assert.equal(claudeStatusAfterInterrupt("agent-exited", ["interrupted"]), undefined);
  assert.equal(claudeStatusAfterInterrupt("working", []), undefined);
});

import { recordWebglLoss, webglGivenUp, WEBGL_LOSS_WINDOW_MS, WEBGL_RETRY_DELAYS_MS } from "./model.ts";

test("losses of every terminal in one GPU crash count as one", () => {
  let losses = recordWebglLoss([], 10_000);
  losses = recordWebglLoss(losses, 10_005);
  losses = recordWebglLoss(losses, 10_400);
  assert.deepEqual(losses, [10_000]);
  assert.equal(webglGivenUp(losses, 10_400), false);
});

test("three GPU crashes within the window keep terminals on the DOM renderer", () => {
  let losses: number[] = [];
  for (const at of [0, 60_000, 120_000]) losses = recordWebglLoss(losses, at);
  assert.equal(webglGivenUp(losses, 120_000), true);
});

test("old GPU crashes expire", () => {
  let losses = recordWebglLoss([], 0);
  losses = recordWebglLoss(losses, 60_000);
  losses = recordWebglLoss(losses, WEBGL_LOSS_WINDOW_MS + 30_000);
  assert.deepEqual(losses, [60_000, WEBGL_LOSS_WINDOW_MS + 30_000]);
  assert.equal(webglGivenUp(losses, WEBGL_LOSS_WINDOW_MS + 30_000), false);
});

test("WebGL retries outlast Chromium's two-minute block after a repeated GPU crash", () => {
  assert.ok(WEBGL_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) > 3 * 60_000);
});

test("rola profilu je jeden riadok používateľa", () => {
  assert.equal(normalizeRole("  Reviewer:\n  robí len review  "), "Reviewer: robí len review");
  assert.equal(normalizeRole("   "), undefined);
  assert.equal(normalizeRole(42), undefined);
  assert.equal(normalizeRole("x".repeat(300))?.length, 200);
});

const P1 = "11111111-1111-4111-8111-111111111111", P2 = "22222222-2222-4222-8222-222222222222";
const profile = (o = {}) => ({ id: P1, name: "Reviewer", role: "Reviewer: robí review", rules: "R", provider: "codex", ...o });

test("profily agentov prežijú uloženie a neplatné vypadnú", () => {
  const raw = { projects: [{ id: "p", name: "P", path: "/p", agentProfiles: [
    profile({ name: "  Re  viewer ", role: "a\n b", rules: "x\r\ny  " }),
    profile({ id: "nie-uuid" }), profile({ id: P2, name: "RE viewer" }), profile({ id: P2, name: "" }),
    profile({ id: P2, name: "Iný", role: " " }), profile({ id: P2, name: "AGY", provider: "antigravity" }),
    profile({ id: P2, name: "Dlhý", rules: "r".repeat(5000) }),
  ] }], sessions: [] };
  const p = parseState(JSON.stringify(raw)).state.projects[0];
  assert.deepEqual(p.agentProfiles?.map(x => x.name), ["Re viewer", "Dlhý"]);
  assert.equal(p.agentProfiles?.[0].role, "a b");
  assert.equal(p.agentProfiles?.[0].rules, "x\ny");
  assert.equal(p.agentProfiles?.[1].rules.length, 4000);
});

test("state without profiles round-trips without new keys", () => {
  const raw = { projects: [{ id: "p", name: "P", path: "/p" }], sessions: [{ id: "s", projectId: "p", provider: "claude", title: "A" }] };
  const saved = JSON.parse(JSON.stringify(parseState(JSON.stringify(raw)).state));
  assert.equal("agentProfiles" in saved.projects[0], false);
  assert.equal("agentProfileId" in saved.sessions[0], false);
});

const agentState = () => {
  const sess = (id: string, projectId: string, provider: string, o = {}) => ({ id, projectId, provider, title: id, agentProfileId: P1, ...o });
  const raw = {
    projects: [{ id: "p", name: "P", path: "/p", agentProfiles: [profile()] }, { id: "q", name: "Q", path: "/q" }],
    sessions: [sess("a", "p", "claude"), sess("b", "q", "codex"), sess("c", "p", "claude", { background: true }),
      sess("d", "p", "shell"), sess("e", "p", "claude", { agentProfileId: P2 }), sess("f", "p", "codex")],
  };
  return parseState(JSON.stringify(raw)).state;
};

test("agentProfileId zostane len pri profile vlastného projektu a nie na pozadí", () => {
  const state = agentState();
  const by = (id: string) => state.sessions.find(s => s.id === id)!;
  assert.equal(agentProfile(state, by("a"))?.id, P1);
  assert.equal(by("a").agentProfileId, P1);
  for (const id of ["b", "c", "d", "e"]) assert.equal(by(id).agentProfileId, undefined, id);
  assert.equal(agentProfile(state, by("b")), undefined);
  assert.equal(agentProfile(state, { ...by("a"), background: true }), undefined);
});

test("numberedName čísluje a zmestí sa do limitu", () => {
  const taken = new Set(["reviewer", "reviewer 2"]);
  assert.equal(numberedName(n => taken.has(n.toLowerCase()), "Reviewer"), "Reviewer 3");
  assert.equal(numberedName(() => false, "Tester"), "Tester");
  assert.equal(numberedName(n => n === "x".repeat(60), "x".repeat(60)).length, 60);
});

test("copyProfile dá nové id a číslo pri zhode mena; deleteProfile spraví agentov klasickými", () => {
  const copy = copyProfile(profile() as never, [profile() as never], P2);
  assert.deepEqual(copy, { ...profile(), id: P2, name: "Reviewer 2" });
  const state = agentState();
  state.sessions.find(s => s.id === "f")!.agentProfileId = P1;
  assert.equal(deleteProfile(state, "p", P1), 2);
  assert.equal(state.sessions.some(s => s.agentProfileId), false);
  assert.equal(state.projects[0].agentProfiles, undefined);
});

test("profileUsage počíta len agentov s profilom vo vlastnom projekte", () => {
  const state = agentState();
  assert.equal(profileUsage(state, "p", P1), 2);
  delete state.sessions.find(s => s.id === "f")!.agentProfileId;
  assert.equal(profileUsage(state, "p", P1), 1);
  state.sessions.find(s => s.id === "f")!.agentProfileId = P1;
  // A background session or a session of another project is not an agent of this profile.
  state.sessions.find(s => s.id === "c")!.agentProfileId = P1;
  state.sessions.find(s => s.id === "b")!.agentProfileId = P1;
  assert.equal(profileUsage(state, "p", P1), 2);
  assert.equal(profileUsage(state, "q", P1), 0);
  assert.equal(profileUsage(state, "p", P2), 0);
});

test("agentToolsState hovorí, kedy treba reštart a kedy nástroje nebudú", () => {
  assert.equal(agentToolsState({ agent: true, running: true, tools: false, possible: true }), "restart");
  assert.equal(agentToolsState({ agent: true, running: false, tools: false, possible: false }), "unavailable");
  assert.equal(agentToolsState({ agent: true, running: true, tools: true, possible: true }), undefined);
  assert.equal(agentToolsState({ agent: false, running: true, tools: false, possible: true }), undefined);
});

test("agentCommand pridá MCP len agentovi s nástrojmi", () => {
  const tail = ` --allowedTools mcp__project-desk --mcp-config "$env:PROJECT_DESK_MCP_CONFIG"`;
  const withTools = agentCommand(session(), DEFAULT_SETTINGS, "windows", true, true)!;
  assert.ok(withTools.endsWith(tail), withTools);
  assert.ok(withTools.indexOf("--settings") < withTools.indexOf("--allowedTools"));
  assert.ok(!agentCommand(session(), DEFAULT_SETTINGS, "windows", true, false)!.includes("--mcp-config"));
  assert.ok(!agentCommand(session({ background: true }), DEFAULT_SETTINGS, "windows", true, true)!.includes("--mcp-config"));
  const codex = agentCommand(session({ provider: "codex" }), DEFAULT_SETTINGS, "windows", true, true)!;
  assert.ok(codex.endsWith(' -c "$env:PROJECT_DESK_CODEX_MCP"'), codex);
  const resumed = agentCommand(session({ provider: "codex", started: true }), DEFAULT_SETTINGS, "windows", true, true)!;
  assert.ok(resumed.includes(`-c "$env:PROJECT_DESK_CODEX_MCP" ${ID}`), resumed);
});

test("codex agent without supported paths launches without the MCP flag", () => {
  assert.equal(agentToolsPossible({ provider: "codex" }, { hooks: true, codexAgentTools: false }), false);
  assert.equal(agentToolsPossible({ provider: "claude", background: true }, { hooks: true, codexAgentTools: true }), false);
  assert.equal(agentToolsPossible({ provider: "claude" }, { hooks: true, codexAgentTools: false }), true);
  assert.equal(agentToolsPossible({ provider: "claude" }, { hooks: false, codexAgentTools: true }), false);
  assert.equal(agentToolsPossible({ provider: "codex" }, { hooks: true, codexAgentTools: true }), true);
  assert.equal(agentToolsPossible({ provider: "shell" }, { hooks: true, codexAgentTools: true }), false);
});
