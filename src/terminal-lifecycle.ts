import { agentCommand, agentProfile, agentToolsPossible, archiveSession, codexHooksFit, backgroundStatus, isUuid, recordSessionExit, withoutNoDaemon,
  statusAfterSpawn, statusAfterStartupTimeout, type PersistedState, type Session, type Status } from "./model.ts";
import { errorText, t } from "./i18n.ts";
import type { MonitoredRuntime, createAgentMonitor } from "./agent-monitor.ts";
import type { Call, OutputChunk, OutputSink } from "./ipc.ts";

export type { OutputChunk };
/** Minimal resources needed for process lifetime; also usable without a DOM in tests. */
export interface LifecycleRuntime extends MonitoredRuntime {
  outputId?: string;
  /** Tauri kanál výstupu; jeho callback ostane registrovaný, kým Rust kanál neukončí. */
  output?: { onmessage: (chunk: OutputChunk) => void };
  term: {
    cols: number; rows: number;
    write(data: string, done?: () => void): void;
    writeln(data: string): void;
    focus(): void;
    dispose(): void;
  };
  fit: { fit(): void };
  webgl?: { dispose(): void };
  colsTimer?: ReturnType<typeof setTimeout>;
  pane: { remove(): void };
  /** Exit requested by Pause: keep the session listed and stopped, not archived. */
  pausing?: boolean;
  /** Pause requested to restart on a new agent version: print this and start again. */
  restartNote?: string;
  /** The running process was launched with the Project Desk messaging tools (set on every start). */
  messagingTools?: boolean;
}

interface Dependencies<R extends LifecycleRuntime> {
  getState: () => PersistedState;
  getInfo: () => { platform: string; hooksEnabled: boolean; codexAgentTools: boolean };
  runtimes: Map<string, R>;
  statuses: Map<string, Status>;
  unread: Set<string>;
  agentMonitor: Pick<ReturnType<typeof createAgentMonitor>, "cancelDiscovery" | "discover" | "forget">;
  isClosing: () => boolean;
  editingId: () => string | undefined;
  createRuntime: (session: Session) => R;
  invoke: Call;
  createOutput: () => OutputSink;
  schedule: (callback: () => void, delay: number) => unknown;
  save: () => void;
  flush: () => Promise<void>;
  statusOf: (id: string) => Status;
  setStatus: (id: string, status: Status, silent?: boolean) => void;
  isWatched: (id: string) => boolean;
  layout: () => void;
  renderSidebar: () => void;
  renderPaneHeads: () => void;
  toast: (message: string) => void;
  confirmBox: (title: string, message: string, action: string) => Promise<boolean>;
  /** The agent process started (not on a failed or instantly exited spawn). */
  onSpawned?: (s: Session) => void;
}

/** Owns start/exit/close ordering and output channels, without installing global listeners. */
export function createTerminalLifecycle<R extends LifecycleRuntime>({ getState, getInfo, runtimes,
  statuses, unread, agentMonitor, isClosing, editingId, createRuntime, invoke, createOutput,
  schedule, save, flush, statusOf, setStatus, isWatched, layout, renderSidebar, renderPaneHeads,
  toast, confirmBox, onSpawned }: Dependencies<R>) {
  const session = (id: string) => getState().sessions.find(s => s.id === id);
  const project = (id: string) => getState().projects.find(p => p.id === id);
  /** Bez toho by callback kanála v `__TAURI_INTERNALS__` držal zatvorený terminál aj s históriou. */
  function releaseOutput(rt: R) {
    if (rt.output) rt.output.onmessage = () => {};
    rt.output = undefined;
  }
  function disposeRuntime(id: string) {
    const rt = runtimes.get(id);
    if (!rt) return;
    if (rt.outputId) void invoke("pty_output_cancel", { outputId: rt.outputId }).catch(console.error);
    releaseOutput(rt);
    clearTimeout(rt.colsTimer);
    rt.webgl?.dispose();
    rt.term.dispose();
    rt.pane.remove();
    runtimes.delete(id);
  }

  const pendingStarts = new Set<string>();

  // One `codex --help` probe per configured command and shell for the app's lifetime.
  const noDaemon = new Map<string, Promise<boolean>>();
  function codexNoDaemon(command: string) {
    const shell = getState().settings.shell;
    const key = `${command}\n${shell}`;
    let supported = noDaemon.get(key);
    if (!supported) {
      supported = invoke("codex_no_daemon", { command, shell }).then(v => v !== false, () => true);
      noDaemon.set(key, supported);
    }
    return supported;
  }

  /** `focus = false`: spustené z mobilu; fokus by desktopu vrátil veľkosť terminálu. */
  async function start(s: Session, focus = true) {
    const p = project(s.projectId);
    if (!p || pendingStarts.has(s.id) || runtimes.get(s.id)?.running || isClosing()) return;
    if (s.provider === "codex" && s.started && !isUuid(s.agentSessionId)) {
      pendingStarts.add(s.id);
      try {
        const exclude = getState().sessions.filter((x) => x.id !== s.id && x.agentSessionId).map((x) => x.agentSessionId!);
        const found = await invoke("recover_codex_session", { cwd: p.path, createdMs: s.createdAt, exclude }).catch(() => null);
        if (session(s.id) !== s || isClosing()) return;
        // Another asynchronous recovery may already have claimed this ID.
        if (isUuid(found) && !getState().sessions.some((x) => x.id !== s.id && x.agentSessionId === found)) {
          s.agentSessionId = found;
          save();
        }
      } finally {
        pendingStarts.delete(s.id);
      }
    }
    // Bez prvého promptu nie je čo obnoviť; nové ID zabráni kolízii s nedokončenou reláciou.
    if (s.provider === "claude" && !s.background && (!s.hasConversation || !isUuid(s.agentSessionId))) {
      s.agentSessionId = crypto.randomUUID();
      s.hasConversation = false;
    }
    const { platform, hooksEnabled, codexAgentTools } = getInfo();
    // Without the hook, session-file discovery still finds the Codex conversation.
    const hooks = hooksEnabled && (s.provider !== "codex" || codexHooksFit(platform, p.path));
    const tools = agentProfile(getState(), s) !== undefined && agentToolsPossible(s, { hooks, codexAgentTools });
    const command = agentCommand(s, getState().settings, platform, hooks, tools);
    s.resumeAfterShutdown = false;
    s.exitCode = undefined;
    s.lastStartAt = Date.now();
    agentMonitor.cancelDiscovery(s.id);
    if (s.provider === "codex" && !s.started) {
      const path = p.path.replace(/\\/g, "/").replace(/\/+$/, "");
      agentMonitor.discover(s.id, getInfo().platform === "windows" ? path.toLowerCase() : path);
    }
    const rt = runtimes.get(s.id) ?? createRuntime(s);
    rt.observation = undefined;
    rt.messagingTools = tools;
    statuses.set(s.id, "starting");
    layout();
    try {
      rt.fit.fit();
    } catch {
      // použijú sa predvolené rozmery
    }

    if (rt.outputId) void invoke("pty_output_cancel", { outputId: rt.outputId }).catch(console.error);
    releaseOutput(rt);
    const outputId = crypto.randomUUID();
    rt.outputId = outputId;
    const output = createOutput();
    rt.output = output;
    output.onmessage = (chunk) => {
      if (rt.outputId !== outputId || runtimes.get(s.id) !== rt) return;
      const through = chunk.ack;
      rt.term.write(chunk.data, through === undefined ? undefined : () => {
        void invoke("pty_output_ack", { outputId, through }).catch(console.error);
      });
    };
    rt.running = true;
    rt.closing = false;
    pendingStarts.add(s.id);
    let untrusted = false;
    try {
      // Persist ownership intent before starting a worker that can outlive this app.
      if (s.background) await flush();
      let launch = command;
      if (s.provider === "codex" && command && withoutNoDaemon(command) !== command
        && !(await codexNoDaemon(s.started ? getState().settings.codexResumeCommand : getState().settings.codexCommand))) {
        launch = withoutNoDaemon(command);
      }
      const spawnCols = rt.term.cols;
      const spawnRows = rt.term.rows;
      const prepared = await invoke("pty_spawn", {
        args: {
          id: s.id,
          outputId,
          cwd: p.path,
          provider: s.provider,
          background: s.background === true,
          claudeCommand: getState().settings.claudeCommand,
          command: launch ?? null,
          shell: getState().settings.shell || null,
          cols: spawnCols,
          rows: spawnRows,
          agent: tools,
        },
        onOutput: output,
      });
      // pty_resize počas spúšťania nič nezmení (PTY ešte nie je zaregistrovaný), napr. keď sa okno
      // po štarte aplikácie maximalizuje. Bez dorovnania by agent kreslil do pôvodnej šírky.
      if (rt.running && runtimes.get(s.id) === rt && (rt.term.cols !== spawnCols || rt.term.rows !== spawnRows)) {
        void invoke("pty_resize", { id: s.id, cols: rt.term.cols, rows: rt.term.rows }).catch(() => {});
      }
      if (prepared) {
        s.agentSessionId = prepared.sessionId;
        if (statusOf(s.id) === "starting") statuses.set(s.id, backgroundStatus(prepared.status));
      }
    } catch (e) {
      rt.running = false;
      untrusted = s.background === true && String(e) === "background.untrusted";
      if (!untrusted) {
        s.stopped = true;
        statuses.set(s.id, "exited");
        rt.term.writeln(`\r\n${errorText(e)}`);
        agentMonitor.cancelDiscovery(s.id);
        save();
        toast(errorText(e));
        layout();
        renderSidebar();
        renderPaneHeads();
        return;
      }
    } finally { pendingStarts.delete(s.id); }
    if (untrusted) {
      if (session(s.id) !== s) return;
      // Claude asks for workspace trust only interactively: continue in this terminal.
      s.background = false;
      rt.term.writeln(t("background.untrusted"));
      save();
      return start(s, focus);
    }
    if (!session(s.id)) return;
    // An instant exit is handled by onExit, but the process did start: a later Start resumes it.
    if (!rt.running) { s.started = true; save(); return; }
    const initialStatus = statusAfterSpawn(statusOf(s.id), s, getInfo().hooksEnabled);
    s.started = true;
    s.stopped = false;
    s.exitCode = undefined;
    statuses.set(s.id, initialStatus);
    const startedAt = s.lastStartAt;
    schedule(() => {
      if (runtimes.get(s.id) !== rt || !rt.running || s.lastStartAt !== startedAt) return;
      setStatus(s.id, statusAfterStartupTimeout(statusOf(s.id)), true);
    }, 15_000);
    save();
    onSpawned?.(s);
    renderSidebar();
    renderPaneHeads();
    if (focus && s.id === getState().ui.activeSessionId && editingId() !== s.id) rt.term.focus();
  }

  function forgetRuntime(id: string) {
    disposeRuntime(id);
    statuses.delete(id);
    unread.delete(id);
    agentMonitor.forget(id);
  }

  function onExit(id: string, code: number | null, systemShutdown = false) {
    agentMonitor.cancelDiscovery(id);
    const rt = runtimes.get(id);
    const s = session(id);
    if (!s) { forgetRuntime(id); return; }
    const paused = rt?.pausing === true;
    const restartNote = paused ? rt?.restartNote : undefined;
    if (rt) { rt.running = false; rt.pausing = false; rt.restartNote = undefined; }
    recordSessionExit(getState(), id, code, rt?.closing ?? false, systemShutdown);
    if (paused) s.exitCode = undefined;
    if (s.background && !rt?.closing) {
      s.stopped = false; // Attachment exited; the worker may still be running.
      statuses.set(id, "sleeping");
      rt?.term.writeln(`\r\n${t("background.detached")}`);
      save(); layout(); renderSidebar(); renderPaneHeads();
      return;
    }
    if (rt?.closing) {
      forgetRuntime(id);
    } else {
      statuses.set(id, "exited");
      rt?.term.writeln(`\r\n${restartNote ?? (paused ? t("session.pausedNotice") : t("session.exitCode", { code: code ?? "?" }))}`);
      if (!paused && !isWatched(id)) unread.add(id);
    }
    save();
    // Persist shutdown recovery without waiting for the debounce or window-close event.
    if (systemShutdown) void flush().catch(e => console.error("Shutdown state save failed", e));
    layout();
    renderSidebar();
    renderPaneHeads();
    if (restartNote && !rt?.closing && !systemShutdown) void start(s, false);
  }

  /** `confirm = false`: potvrdil to už niekto inde (mobil). */
  async function closeSession(s: Session, confirm = true) {
    if (pendingStarts.has(s.id)) { toast(t("background.starting")); return; }
    const rt = runtimes.get(s.id);
    const confirmed = async () => !confirm || await confirmBox(t("close.title"), t("close.body", { title: s.title }), t("common.close"));
    if (s.background && !rt?.running) {
      if (!(await confirmed())) return;
      try { await invoke("pty_kill", { id: s.id }); } catch (e) { toast(errorText(e)); return; }
    }
    if (rt?.running) {
      if (!(await confirmed())) return;
      // It may have exited while the confirmation dialog was open.
      if (rt.running) {
        rt.closing = true;
        await invoke("pty_kill", { id: s.id }).catch((e) => { rt.closing = false; toast(errorText(e)); });
        return; // onExit uprace
      }
    }
    archiveSession(getState(), s.id);
    forgetRuntime(s.id);
    save();
    layout();
    renderSidebar();
  }

  /** Agents resume their conversation on Start again; shells and detachable workers have nothing to pause. */
  function canPause(s: Session) {
    return s.provider !== "shell" && !s.background && !pendingStarts.has(s.id) && runtimes.get(s.id)?.running === true;
  }

  /** `confirm = false`: potvrdil to už niekto inde (mobil). */
  async function pauseSession(s: Session, confirm = true) {
    if (!canPause(s)) return;
    if (confirm && (statusOf(s.id) === "working" || statusOf(s.id) === "background-task")
      && !(await confirmBox(t("pause.title"), t("pause.body", { title: s.title }), t("session.pause")))) return;
    const rt = runtimes.get(s.id);
    if (!rt?.running || rt.closing) return;
    rt.pausing = true;
    await invoke("pty_kill", { id: s.id }).catch((e) => { rt.pausing = false; toast(errorText(e)); });
  }

  /** Without confirmation: callers restart only idle sessions. The conversation resumes. */
  async function restartSession(s: Session, note: string) {
    const rt = runtimes.get(s.id);
    if (!canPause(s) || !rt || rt.closing || rt.pausing) return;
    rt.pausing = true;
    rt.restartNote = note;
    await invoke("pty_kill", { id: s.id }).catch((e) => { rt.pausing = false; rt.restartNote = undefined; toast(errorText(e)); });
  }

  return { start, onExit, closeSession, pauseSession, restartSession, canPause, forgetRuntime, isStarting: (id: string) => pendingStarts.has(id) };
}
