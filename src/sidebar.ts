import { $, el, iconButton, onNextFrame } from "./dom.ts";
import { createBranches } from "./branches.ts";
import { openSessionMenu, openActionMenu, type MenuAction } from "./session-menu.ts";
import { ATTENTION, folderName, moveProject, moveSession, orderedProjects, railSessions, sessionsOf, PROVIDER_LABEL,
  type PersistedState, type Project, type Provider, type Session, type Status } from "./model.ts";
import { t } from "./i18n.ts";

interface SidebarDependencies {
  getState(): PersistedState;
  runtimes: ReadonlyMap<string, { running: boolean; term: { focus(): void } }>;
  unread: ReadonlySet<string>;
  providerIcons: Record<Provider, string>;
  loadBranch(path: string): Promise<string | null>;
  statusOf(id: string): Status;
  statusLabel(status: Status, sessionId?: string): string;
  contextLabel(session: Session): string;
  save(): void;
  renderPaneHeads(): void;
  select(id: string): void;
  createSession(project: Project, provider: Provider): void;
  start(session: Session): Promise<unknown>;
  closeSession(session: Session): Promise<unknown>;
  pauseSession(session: Session): Promise<unknown>;
  canPause(session: Session): boolean;
  removeProject(project: Project): Promise<unknown>;
  openEditor(path: string): void;
  /** Platform label and action for opening the project folder in the file manager. */
  openFolderLabel(): string;
  openFolder(path: string): void;
  /** The terminal area changed width (auto-hide toggled). */
  layoutChanged(): void;
  showImport(project: Project): void;
  showInfo(session: Session): void;
  /** Zruší neprečítaný stav relácie (ručný aj z notifikácií). */
  markRead(id: string): void;
  jumpAttention(): void;
  showClosedSessions(): void;
  /** Každé prekreslenie zoznamu (zmena relácií, názvov, poradia); main z neho publikuje snímok pre mobil. */
  rendered?(): void;
  /** `true` when the render was postponed (a press on a sidebar control is still down). */
  deferRender?(render: () => void): boolean;
  showNotifications(): void;
  refreshNotifications(): void;
  /** Relácia ťahaná nad terminálom: `hover` ukáže, kam padne (false = nie nad panelom). */
  paneDrop: { hover(id: string, x: number, y: number): boolean; drop(id: string, x: number, y: number): void; clear(): void };
  /** Pohľady projektu (uložené rozloženia s `projectId`). */
  openView(id: string): void;
  saveView(project: Project, id?: string): void;
  manageViews(): void;
  /** Voliteľné Git funkcie (zapínajú sa v nastaveniach). */
  showChanges(project: Project, session?: Session): void;
  hasTurn(session: Session): boolean;
  newWorktree(project: Project): void;
  /** Messages between agents (sessions with a profile) of a project. */
  messaging: {
    show(project: Project): void; count(projectId: string): number; unseen(sessionId: string): number;
    activity(sessionId: string): { kind: "held" | "waits" | "task" | "answer"; text: string; hint: string } | undefined;
    busy(projectId: string): boolean; stop(projectId: string): void; stopped(projectId: string): boolean;
  };
  /** Agent profiles: the dialogs, and what the list shows under an agent. */
  agents: {
    newAgent(project: Project): void; library(project: Project): void; assign(session: Session): void;
    toolsState(session: Session): "restart" | "unavailable" | undefined;
    role(session: Session): string | undefined;
    hasAgents(projectId: string): boolean;
  };
}

/** Owns sidebar DOM and transient interaction state; application state stays with the caller. */
export function createSidebar(deps: SidebarDependencies) {
  const { getState, runtimes, unread, statusOf, statusLabel, contextLabel, save,
    renderPaneHeads, select, createSession, start, closeSession, pauseSession, canPause, removeProject,
    openEditor, openFolderLabel, openFolder, showImport, showInfo, markRead, jumpAttention, showClosedSessions } = deps;
  const PROVIDER_ICON = deps.providerIcons;
  const session = (id: string) => getState().sessions.find(s => s.id === id);
  let attentionOnly = false;
  /** Projekty, v ktorých sú skryté relácie práve rozbalené (len do reštartu). */
  const showHidden = new Set<string>();
  // Premenovanie priamo v zozname. Sidebar sa prekresľuje aj pri zmene stavu,
  // preto si rozpísaný text držíme mimo DOM.
  let editing: { id: string; draft: string; selectAll: boolean; project?: boolean } | undefined;
  let rerendering = false;

  function markUnread(id: string) {
    const s = session(id);
    if (!s) return;
    s.markedUnread = true;
    save();
    renderSidebar();
  }

  function startRename(s: Session, render = true) {
    editing = { id: s.id, draft: s.title, selectAll: true };
    if (render) renderSidebar();
  }

  function startProjectRename(p: Project) {
    editing = { id: p.id, draft: p.name, selectAll: true, project: true };
    renderSidebar();
  }

  function finishRename(commit: boolean) {
    if (!editing) return;
    const title = editing.draft.trim();
    if (editing.project) {
      const p = getState().projects.find(x => x.id === editing!.id);
      editing = undefined;
      // Prázdny názov vráti meno priečinka.
      if (p && commit) {
        p.name = (title || folderName(p.path)).slice(0, 200);
        save();
        renderPaneHeads();
      }
      renderSidebar();
      runtimes.get(getState().ui.activeSessionId ?? "")?.term.focus();
      return;
    }
    const s = session(editing.id);
    editing = undefined;
    if (s && commit && title) {
      s.title = title;
      save();
      renderPaneHeads();
    }
    renderSidebar();
    runtimes.get(getState().ui.activeSessionId ?? "")?.term.focus();
  }

  function renameInput(): HTMLInputElement {
    const input = el("input", "title-edit");
    input.type = "text";
    input.value = editing!.draft;
    input.spellcheck = false;
    input.addEventListener("input", () => {
      if (editing) editing.draft = input.value;
    });
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") finishRename(true);
      else if (e.key === "Escape") finishRename(false);
    });
    input.addEventListener("blur", () => {
      if (!rerendering) finishRename(true);
    });
    for (const ev of ["click", "dblclick", "mousedown"]) input.addEventListener(ev, (e) => e.stopPropagation());
    return input;
  }

  function renderAttention() {
    const root = $("#attention");
    const count = (status: Status) => getState().sessions.filter((s) => statusOf(s.id) === status).length;
    const summary = el("div", "attention-summary", t("attention.summary", {
      waiting: count("needs-you"), done: count("done"), working: count("working") + count("background-task"),
    }));
    const filter = el("button", attentionOnly ? "on" : "", t("sidebar.attention"));
    filter.id = "btn-attention";
    filter.setAttribute("aria-pressed", String(attentionOnly));
    filter.onclick = () => { attentionOnly = !attentionOnly; renderSidebar(); };
    const next = iconButton("→", t("attention.next"), jumpAttention);
    next.disabled = !getState().sessions.some(s => ATTENTION.has(statusOf(s.id)));
    root.replaceChildren(summary, filter, next);
    const footer = $("#sidebar-footer");
    const history = el("button", "", t("sidebar.history"));
    history.id = "btn-history";
    history.onclick = showClosedSessions;
    const alerts = el("button", "", t("sidebar.notifications"));
    alerts.id = "btn-notifications";
    const unreadCount = getState().notifications.filter(n => !n.read).length;
    if (unreadCount) alerts.append(el("span", "count-badge", String(unreadCount)));
    alerts.onclick = deps.showNotifications;
    footer.replaceChildren(alerts, history);
    deps.refreshNotifications();
  }


  // Presúvanie projektov a relácií ťahaním. Počas ťahania sa zoznam neprekresľuje, inak by zmizol cieľ.
  let drag: { moved: boolean } | undefined;
  // Pustenie mimo okna nemusí poslať pointerup; nové ťahanie vtedy staré zruší.
  let dragListeners: AbortController | undefined;

  /** `targets` sú selektor povolených cieľov (s `data-id`), `drop` dostane cieľ a stranu. */
  function startDrag(e: PointerEvent, box: HTMLElement, targets: string, drop: (toId: string, after: boolean) => void, sessionId?: string) {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
    e.stopPropagation();
    dragListeners?.abort();
    document.querySelectorAll(".dragging").forEach((x) => x.classList.remove("dragging"));
    const listeners = dragListeners = new AbortController();
    const startX = e.clientX, startY = e.clientY;
    drag = { moved: false };
    let target: { id: string; after: boolean } | undefined;
    // Relácia pustená nad terminálom rozdelí panel (`paneDrop` v main).
    let onPane: { x: number; y: number } | undefined;
    const clearMarks = () => document.querySelectorAll(".drop-before, .drop-after").forEach((x) => x.classList.remove("drop-before", "drop-after"));
    const move = (ev: PointerEvent) => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      drag.moved = true;
      box.classList.add("dragging");
      clearMarks();
      onPane = sessionId && deps.paneDrop.hover(sessionId, ev.clientX, ev.clientY) ? { x: ev.clientX, y: ev.clientY } : undefined;
      const over = onPane ? undefined : document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>(targets);
      target = undefined;
      if (over?.dataset.id && over !== box) {
        const r = over.getBoundingClientRect();
        target = { id: over.dataset.id, after: ev.clientY > r.top + r.height / 2 };
        over.classList.add(target.after ? "drop-after" : "drop-before");
      }
    };
    const up = () => {
      listeners.abort();
      clearMarks();
      deps.paneDrop.clear();
      box.classList.remove("dragging");
      if (!drag?.moved) {
        drag = undefined;
        return;
      }
      if (sessionId && onPane) deps.paneDrop.drop(sessionId, onPane.x, onPane.y);
      else if (target) {
        drop(target.id, target.after);
        save();
      }
      // Click, ktorý príde hneď po pustení, ešte uvidí `moved` a nič neprepne.
      window.setTimeout(() => {
        drag = undefined;
        renderSidebar();
      }, 0);
    };
    const cancel = () => { target = undefined; onPane = undefined; up(); };
    const { signal } = listeners;
    window.addEventListener("pointermove", move, { signal });
    window.addEventListener("pointerup", up, { signal });
    window.addEventListener("pointercancel", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
  }

  // Automatické skrývanie: panel sa zúži na pás s bodkami stavu a pri prejdení myšou
  // sa vysunie nad terminál, takže terminál nemení šírku.
  const aside = $("#sidebar");
  const rail = $("#sidebar-rail");
  const autoHideButton = $("#btn-autohide");
  let hideTimer: number | undefined;
  const autoHide = () => getState().ui.sidebarAutoHide === true;
  function applyAutoHide() {
    const on = autoHide();
    document.body.classList.toggle("sidebar-auto", on);
    rail.hidden = !on;
    autoHideButton.setAttribute("aria-pressed", String(on));
    autoHideButton.title = t(on ? "sidebar.autoHideOff" : "sidebar.autoHide");
    if (!on) aside.classList.remove("peek");
    renderRail();
    deps.layoutChanged();
  }
  function toggleAutoHide() {
    getState().ui.sidebarAutoHide = !autoHide();
    save();
    applyAutoHide();
  }
  autoHideButton.onclick = toggleAutoHide;
  function peek() {
    window.clearTimeout(hideTimer);
    if (autoHide()) aside.classList.add("peek");
  }
  /** Zasunie panel, až keď nad ním nie je myš a nič v ňom práve neprebieha (menu, premenovanie, ťahanie). */
  function scheduleHide() {
    window.clearTimeout(hideTimer);
    if (!autoHide()) return;
    hideTimer = window.setTimeout(() => {
      if (!aside.classList.contains("peek")) return;
      const typing = aside.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement;
      if (aside.matches(":hover") || rail.matches(":hover") || sidebarMenuOpen || drag || editing || typing) scheduleHide();
      else aside.classList.remove("peek");
    }, 350);
  }
  rail.addEventListener("pointerenter", peek);
  aside.addEventListener("pointerenter", peek);
  aside.addEventListener("pointerleave", scheduleHide);
  aside.addEventListener("focusin", peek);
  aside.addEventListener("focusout", scheduleHide);
  function renderRail() {
    if (!autoHide()) { rail.replaceChildren(); return; }
    const open = el("button", "rail-open", "»");
    open.title = open.ariaLabel = t("sidebar.autoHideOff");
    open.onclick = toggleAutoHide;
    const groups = railSessions(getState(), statusOf).map(({ project, sessions }) => {
      const group = el("div", "rail-group");
      group.title = project.name;
      for (const s of sessions) {
        const st = statusOf(s.id);
        const dot = el("button", `rail-dot dot ${st}`);
        dot.classList.toggle("active", s.id === getState().ui.activeSessionId);
        dot.title = dot.ariaLabel = `${project.name} · ${s.title}: ${statusLabel(st)}`;
        dot.onclick = () => select(s.id);
        group.append(dot);
      }
      return group;
    });
    rail.replaceChildren(open, ...groups);
  }

  let closeSessionMenu: (() => void) | undefined;
  let sidebarMenuOpen = false;
  const refreshAfterMenu = onNextFrame(() => renderSidebar());
  function sidebarMenuClosed() {
    sidebarMenuOpen = false; closeSessionMenu = undefined; refreshAfterMenu();
  }
  function actionsButton(actions: () => MenuAction[], focusId: string) {
    const button = iconButton("⋯", t("sidebar.more"), () => {
      const wasOpen = button.getAttribute("aria-expanded") === "true";
      closeSessionMenu?.();
      if (wasOpen) return;
      sidebarMenuOpen = true;
      closeSessionMenu = openActionMenu(button, actions(), sidebarMenuClosed);
    });
    button.dataset.focusId = focusId;
    button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false");
    button.onkeydown = e => { if (e.key === "ArrowDown") { e.preventDefault(); button.click(); } };
    return button;
  }

  const branches = createBranches(deps.loadBranch, () => renderSidebar());
  function refreshBranches(revisit: boolean | number = false, paths = getState().projects.map(p => p.path)) {
    branches.configure(getState().settings.showGitBranch, getState().projects.map(p => p.path));
    branches.refresh(paths, revisit);
  }
  function renderSidebar() {
    if (deps.deferRender?.(renderSidebar)) return;
    deps.rendered?.();
    renderRail();
    refreshBranches();
    if (drag || sidebarMenuOpen) return;
    closeSessionMenu?.();
    closeSessionMenu = undefined;
    const focused = document.activeElement as HTMLElement;
    const focusId = focused.closest("#sidebar") ? focused.dataset.focusId || focused.id : undefined;
    renderAttention();
    const root = $("#projects");
    const prevInput = root.querySelector<HTMLInputElement>("input.title-edit");
    const caret = prevInput ? [prevInput.selectionStart ?? 0, prevInput.selectionEnd ?? 0] : undefined;
    rerendering = true;
    root.replaceChildren();
    rerendering = false;
    let editInput: HTMLInputElement | undefined;
    for (const p of orderedProjects(getState().projects)) {
      if (attentionOnly && !sessionsOf(getState(), p.id).some((s) => ATTENTION.has(statusOf(s.id)))) continue;
      const box = el("div", "project");
      box.dataset.id = p.id;
      const row = el("div", "project-row");
      row.title = t("project.rowTitle", { path: p.path });
      const actions = el("span", "row-actions");
      const defaultProvider = getState().settings.defaultProvider;
      const launch = iconButton("+", t("project.newDefault", { provider: PROVIDER_LABEL[defaultProvider] }), () => void createSession(p, getState().settings.defaultProvider));
      const more = iconButton("▾", t("project.otherSessions"), () => {
        const wasOpen = more.getAttribute("aria-expanded") === "true";
        closeSessionMenu?.();
        if (!wasOpen) {
          sidebarMenuOpen = true;
          closeSessionMenu = openSessionMenu(more, getState().settings.defaultProvider, (provider) => void createSession(p, provider), () => showImport(p), sidebarMenuClosed,
            { newAgent: () => deps.agents.newAgent(p), library: () => deps.agents.library(p) });
        }
      });
      more.setAttribute("aria-haspopup", "menu");
      more.setAttribute("aria-expanded", "false");
      more.onkeydown = (e) => {
        if (e.key === "ArrowDown") { e.preventDefault(); more.click(); }
      };
      const launcher = el("span", "session-launcher");
      launcher.append(launch, more);
      launch.dataset.focusId = `launch-${p.id}`; more.dataset.focusId = `providers-${p.id}`;
      actions.append(launcher, actionsButton(() => [
        { label: t("project.openEditor"), run: () => openEditor(p.path) },
        { label: openFolderLabel(), run: () => openFolder(p.path) },
        ...(getState().settings.changesPanel ? [{ label: t("project.changes"), run: () => deps.showChanges(p) }] : []),
        ...(getState().settings.worktrees ? [{ label: t("worktree.new"), run: () => deps.newWorktree(p) }] : []),
        { label: t("project.rename"), run: () => startProjectRename(p) },
        { label: t("views.save"), run: () => deps.saveView(p) },
        { label: t(p.pinned ? "project.unpin" : "project.pin"), run: () => { p.pinned = !p.pinned; save(); renderSidebar(); } },
        { label: t("project.remove"), danger: true, separator: true, run: () => void removeProject(p) },
      ], `project-menu-${p.id}`));
      const name = el("span", "name", p.name);
      name.title = p.name;
      const renaming = editing?.project && editing.id === p.id;
      const branch = branches.get(p.path);
      if (branch && !renaming) {
        name.append(el("span", "git-branch", " · " + branch));
        name.title = p.name + " · " + branch;
      }
      if (renaming) {
        editInput = renameInput();
        name.replaceChildren(editInput);
      } else if (p.pinned) name.prepend(el("span", "pin", "★ "));
      const disclosure = el("div", "project-disclosure");
      disclosure.setAttribute("role", "button"); disclosure.tabIndex = 0;
      disclosure.dataset.focusId = `project-${p.id}`;
      disclosure.setAttribute("aria-expanded", String(!p.collapsed || attentionOnly));
      disclosure.setAttribute("aria-label", p.name);
      disclosure.append(el("span", "chev", p.collapsed ? "▸" : "▾"), name);
      const waiting = sessionsOf(getState(), p.id).filter(s => statusOf(s.id) === "needs-you").length;
      if (p.collapsed && waiting) {
        const badge = el("span", "count-badge waiting", String(waiting));
        badge.title = t("sidebar.waiting", { n: waiting }); disclosure.append(badge);
        disclosure.setAttribute("aria-label", `${p.name}: ${badge.title}`);
      }
      row.append(disclosure, actions);
      disclosure.onkeydown = e => {
        if (e.target instanceof HTMLInputElement) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); row.click(); }
      };
      row.addEventListener("pointerdown", (e) => e.target instanceof HTMLInputElement || startDrag(e, box, ".project", (toId, after) => {
        getState().projects = moveProject(getState().projects, p.id, toId, after);
      }));
      row.addEventListener("click", () => {
        if (drag?.moved) return;
        p.collapsed = !p.collapsed;
        if (!p.collapsed) refreshBranches(true, [p.path]);
        save();
        renderSidebar();
      });
      box.append(row);

      if (!p.collapsed || attentionOnly) {
        const all = sessionsOf(getState(), p.id);
        // Filter pozornosti ukazuje aj skryté; inak sú skryté len po rozbalení, na svojom mieste.
        const hiddenCount = attentionOnly ? 0 : all.filter((s) => s.hidden).length;
        for (const s of all) {
          if (attentionOnly && !ATTENTION.has(statusOf(s.id))) continue;
          if (s.hidden && hiddenCount && !showHidden.has(p.id)) continue;
          const st = statusOf(s.id);
          const item = el("div", "session");
          item.classList.toggle("is-hidden", s.hidden === true && hiddenCount > 0);
          item.dataset.id = s.id;
          item.classList.toggle("active", s.id === getState().ui.activeSessionId);
          const isUnread = s.markedUnread === true || unread.has(s.id) || getState().notifications.some(n => n.sessionId === s.id && !n.read);
          item.classList.toggle("unread", isUnread);
          const body = el("div", "body");
          body.tabIndex = 0; body.setAttribute("role", "button"); body.dataset.focusId = `session-${s.id}`;
          body.setAttribute("aria-label", `${s.title}, ${PROVIDER_LABEL[s.provider]}, ${statusLabel(st, s.id)}${s.interrupted ? `, ${t("session.interrupted")}` : ""}`);
          body.setAttribute("aria-pressed", String(s.id === getState().ui.activeSessionId));
          body.onkeydown = e => {
            if (e.target instanceof HTMLInputElement) return;
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(s.id); }
          };
          if (editing?.id === s.id) {
            body.removeAttribute("role"); body.removeAttribute("aria-pressed"); body.tabIndex = -1;
            editInput = renameInput();
            const line = el("div", "title");
            line.append(document.createTextNode(`${PROVIDER_ICON[s.provider]}  `), editInput);
            body.append(line);
          } else {
            const title = el("div", "title", `${PROVIDER_ICON[s.provider]}  ${s.title}`);
            // Celý názov na hover, len keď je orezaný.
            title.onmouseenter = () => { title.title = title.scrollWidth > title.clientWidth ? s.title : ""; };
            body.append(title);
          }
          const sub = el("div", "sub", `${statusLabel(st, s.id)}${s.stopped && s.exitCode != null ? ` (${s.exitCode})` : ""}${contextLabel(s)}`);
          if (s.interrupted) {
            const mark = el("span", "interrupted", ` · ${t("session.interrupted")}`);
            mark.title = t("session.interruptedHint");
            sub.append(mark);
          }
          const incoming = deps.messaging.unseen(s.id);
          if (incoming) {
            const mark = el("span", "messaging-badge", ` · ✉ ${incoming}`);
            mark.title = t("messaging.unread", { n: incoming });
            sub.append(mark);
          }
          body.append(sub);
          const role = deps.agents.role(s);
          if (role) {
            const line = el("div", "sub messaging-role", `⇄ ${role}`);
            line.title = role;
            body.append(line);
          }
          const tools = deps.agents.toolsState(s);
          if (tools) body.append(el("div", `sub agent-tools ${tools}`, t(tools === "restart" ? "agents.restartHint" : "agents.noTools")));
          const exchange = deps.messaging.activity(s.id);
          if (exchange) {
            const line = el("div", `sub messaging-activity ${exchange.kind}`, exchange.text);
            line.title = exchange.hint;
            body.append(line);
          }
          const actions = el("span", "row-actions");
          if (!runtimes.get(s.id)?.running) {
            const restart = iconButton("↻", t("session.restart"), () => void start(s));
            restart.dataset.focusId = `restart-${s.id}`; actions.append(restart);
          }
          const sessionActions = () => [
            { label: t("session.rename"), run: () => startRename(s) },
            { label: t("session.info"), run: () => showInfo(s) },
            ...(s.provider === "claude" || s.provider === "codex" ? [{ label: t("agents.assign"), run: () => deps.agents.assign(s) }] : []),
            ...(deps.hasTurn(s) ? [{ label: t("session.turnChanges"), run: () => deps.showChanges(p, s) }] : []),
            { label: t(isUnread ? "session.markRead" : "session.markUnread"), run: () => isUnread ? markRead(s.id) : markUnread(s.id) },
            { label: t(s.hidden ? "session.unhide" : "session.hide"), run: () => { s.hidden = !s.hidden; save(); renderSidebar(); } },
            ...(canPause(s) ? [{ label: t("session.pause"), run: () => void pauseSession(s) }] : []),
            { label: t(runtimes.get(s.id)?.running ? "session.closeTerminal" : "session.removeFromList"), danger: true, separator: true, run: () => void closeSession(s) },
          ];
          const moreActions = actionsButton(sessionActions, `session-menu-${s.id}`);
          actions.append(moreActions);
          item.append(el("span", `dot ${st}`), body, actions);
          item.addEventListener("pointerdown", (e) => startDrag(e, item, `.project[data-id="${CSS.escape(p.id)}"] .session`, (toId, after) => {
            getState().sessions = moveSession(getState().sessions, s.id, toId, after);
          }, s.id));
          item.addEventListener("click", () => { if (!drag?.moved) select(s.id); });
          item.addEventListener("dblclick", () => startRename(s));
          item.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            moreActions.click();
          });
          box.append(item);
        }
        if (hiddenCount) {
          const open = showHidden.has(p.id);
          const toggle = el("button", "hidden-toggle", t(open ? "sidebar.collapseHidden" : "sidebar.hiddenCount", { n: hiddenCount }));
          toggle.dataset.focusId = `hidden-${p.id}`;
          toggle.setAttribute("aria-expanded", String(open));
          toggle.onclick = () => { if (open) showHidden.delete(p.id); else showHidden.add(p.id); renderSidebar(); };
          box.append(toggle);
        }
        // The messages row: projects with an agent or with messages in this run.
        if (!attentionOnly && (deps.messaging.count(p.id) > 0 || deps.agents.hasAgents(p.id))) {
          const feed = el("button", "hidden-toggle", t("messaging.row", { n: deps.messaging.count(p.id) }));
          // After "Stop agents": no messages until the user types in one of the project's sessions.
          if (deps.messaging.stopped(p.id)) feed.append(el("span", "messaging-stopped", ` · ${t("messaging.stoppedRow")}`));
          feed.dataset.focusId = `messaging-${p.id}`;
          feed.onclick = () => deps.messaging.show(p);
          box.append(feed);
          if (deps.messaging.busy(p.id)) {
            const stop = el("button", "hidden-toggle messaging-stop", t("messaging.stop"));
            stop.title = t("messaging.stopHint");
            stop.dataset.focusId = `messaging-stop-${p.id}`;
            stop.onclick = () => deps.messaging.stop(p.id);
            box.append(stop);
          }
        }
        if (!attentionOnly) for (const view of getState().savedLayouts.filter(l => l.projectId === p.id)) {
          const item = el("div", "project-view");
          item.dataset.focusId = `view-${view.id}`;
          const open = el("button", "project-view-open", `▦  ${view.name}`);
          open.title = t("views.open", { name: view.name });
          open.onclick = () => deps.openView(view.id);
          const actions = el("span", "row-actions");
          actions.append(actionsButton(() => [
            { label: t("layouts.update"), run: () => deps.saveView(p, view.id) },
            { label: t("views.manage"), run: () => deps.manageViews() },
            { label: t("layouts.delete"), danger: true, separator: true, run: () => {
              getState().savedLayouts = getState().savedLayouts.filter(l => l.id !== view.id);
              save(); renderSidebar();
            } },
          ], `view-menu-${view.id}`));
          item.append(open, actions);
          box.append(item);
        }
      }
      root.append(box);
    }
    if (!root.children.length && attentionOnly) root.append(el("p", "sidebar-empty", t("sidebar.empty")));
    if (focusId && !focused.isConnected && document.activeElement === document.body) {
      const target = Array.from(document.querySelectorAll<HTMLElement>("#sidebar [data-focus-id], #sidebar [id]"))
        .find(node => node.dataset.focusId === focusId || node.id === focusId);
      target?.focus({ preventScroll: true });
    }
    if (editInput && editing) {
      editInput.focus();
      if (editing.selectAll) {
        editInput.select();
        editing.selectAll = false;
      } else {
        const [from, to] = caret ?? [editInput.value.length, editInput.value.length];
        editInput.setSelectionRange(from, to);
      }
    }
  }

  return {
    render: renderSidebar, refreshBranches, startRename, toggleAutoHide, applyAutoHide,
    editingId: () => editing?.id,
    revealSession(id: string) {
      if (attentionOnly && !ATTENTION.has(statusOf(id))) attentionOnly = false;
    },
  };
}
