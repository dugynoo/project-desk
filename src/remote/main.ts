// Mobilná stránka vzdialeného prístupu: zoznam sessions a živý terminál cez WebSocket.
import "@xterm/xterm/css/xterm.css";
import "./remote.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { errorText, setLang, t, type Key } from "../i18n.ts";
import type { RemoteSnapshot } from "../model.ts";
import { PROTOCOL, REMOTE_KEYS, closeAction, optionKeys, parseServerMsg, reconnectDelay, tokenFromPairing, tokenRejected, type ChatItem, type ClientMsg, type ServerMsg } from "./protocol.ts";
import { parseMarkdown, type Block, type Inline } from "./markdown.ts";
import { dropTarget, reorder } from "./reorder.ts";
import { keepScroll, type ChatBox } from "./chat-scroll.ts";
import { parseDrafts, pruneDrafts, withDraft, type Drafts } from "./drafts.ts";
import { b64url, fromB64url } from "../web-push.ts";

type RemoteSession = RemoteSnapshot["sessions"][number];

const TOKEN_KEY = "pd.remote.token";
/** Rozpísané, neodoslané správy; len v tomto prehliadači, po odoslaní sa zmažú. */
const DRAFTS_KEY = "pd.remote.drafts";

function loadDrafts(): Drafts {
  try { return parseDrafts(localStorage.getItem(DRAFTS_KEY)); } catch { return {}; }
}

function saveDrafts(drafts: Drafts) {
  try {
    if (Object.keys(drafts).length) localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    else localStorage.removeItem(DRAFTS_KEY);
  } catch { /* súkromný režim */ }
}
const COLLAPSED_KEY = "pd.remote.collapsed";
const app = document.getElementById("app")!;
// Zoznam a otvorená session; na úzkej obrazovke sa striedajú, na širokej sú vedľa seba (CSS).
const listEl = h("div", "list");
const paneEl = h("div", "pane");

let snapshot: RemoteSnapshot | null = null;
let openId: string | null = null;
let ws: WebSocket | null = null;
let attempt = 0;
/** Neúspešné pripojenia za sebou (socket sa ani neotvoril). */
let failures = 0;
/** Token neplatí: čakáme na nové spárovanie, nepripájame sa. */
let stopped = false;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let connected = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

let term: Terminal | null = null;
let fit: FitAddon | null = null;
let resizeObserver: ResizeObserver | null = null;

/** Chat číta session súbor a veľkosť PTY nemení; terminál je živý PTY ako na desktope. */
type Mode = "chat" | "terminal";
let mode: Mode = "terminal";
let chatEl: HTMLElement | null = null;
/** Najviac toľko správ v DOM; staršie sa odstránia zhora. */
const CHAT_DOM_LIMIT = 600;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Session, ktorú treba otvoriť, keď príde v snímku (klik na notifikáciu, nová session z mobilu). */
let pendingOpen: string | null = null;

// Klik na notifikáciu otvorí stránku s `#s=<id>`.
{
  const m = /^#s=(.+)$/.exec(location.hash);
  if (m) {
    try { pendingOpen = decodeURIComponent(m[1]!); } catch { /* poškodený odkaz */ }
    history.replaceState(null, "", location.pathname + location.search);
  }
}

function openPending() {
  if (!pendingOpen || !snapshot?.sessions.some((s) => s.id === pendingOpen)) return;
  const id = pendingOpen;
  pendingOpen = null;
  openSession(id);
}

// Token z odkazu `#t=...`; uloží sa a z URL zmizne.
function loadToken(): string | null {
  const m = /^#t=(.+)$/.exec(location.hash);
  if (m) {
    history.replaceState(null, "", location.pathname + location.search);
    let token: string;
    try { token = decodeURIComponent(m[1]); } catch { return null; } // poškodený odkaz: znova spárovať
    try { localStorage.setItem(TOKEN_KEY, token); } catch { /* súkromný režim */ }
    return token;
  }
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

/**
 * Párovanie bez QR: aplikácia pridaná na plochu iPhonu má vlastné úložisko, token jej treba vložiť
 * ako odkaz.
 */
function pairScreen(text: string): HTMLElement {
  const wrap = h("div", "pair");
  wrap.append(h("p", "", text));
  const form = h("form", "pair-form");
  const input = h("input", "text");
  input.type = "url";
  input.placeholder = t("remote.pasteLabel");
  input.setAttribute("aria-label", t("remote.pasteLabel"));
  input.autocomplete = "off";
  const ok = h("button", "send", t("remote.pasteConnect"));
  ok.type = "submit";
  form.append(input, ok);
  form.onsubmit = (e) => {
    e.preventDefault();
    const token = tokenFromPairing(input.value);
    if (!token) return;
    location.replace(`${location.pathname}#t=${encodeURIComponent(token)}`);
    location.reload();
  };
  wrap.append(form);
  return wrap;
}

function send(msg: ClientMsg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect(token: string) {
  if (stopped) return;
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  let sock: WebSocket;
  try {
    sock = new WebSocket(`${scheme}//${location.host}/ws`, [PROTOCOL, `auth.${token}`]);
  } catch {
    failures++;
    scheduleReconnect(token);
    return;
  }
  ws = sock;
  let opened = false;
  sock.onopen = () => {
    opened = true;
    connected = true;
    attempt = 0;
    failures = 0;
    renderBanner();
    void syncPush();
    // po znovupripojení znova odoberáme otvorenú session (skrytá stránka až po návrate)
    if (openId && !document.hidden) attach();
  };
  sock.onmessage = (ev) => {
    if (typeof ev.data !== "string") return;
    let msg: ServerMsg | null = null;
    try { msg = parseServerMsg(ev.data); } catch { /* neplatná správa */ }
    if (msg) handle(msg);
  };
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null;
    connected = false;
    if (!opened) failures++;
    const action = closeAction(ev.code, opened, failures);
    if (action === "repair") return showRepair();
    renderBanner();
    if (action === "retry") return scheduleReconnect(token);
    // Socket nás opakovane odmieta: nové párovanie, len ak server povie, že token neplatí.
    void authStatus(token).then((status) => (tokenRejected(status) ? showRepair() : scheduleReconnect(token)));
  };
  sock.onerror = () => sock.close();
}

function scheduleReconnect(token: string) {
  if (stopped) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(token), reconnectDelay(attempt++));
}

async function authStatus(token: string): Promise<number | null> {
  try {
    return (await fetch("/auth", { cache: "no-store", headers: { Authorization: `Bearer ${token}` } })).status;
  } catch {
    return null;
  }
}

/** Párovací kód sa zmenil; ďalšie pokusy by len zlyhávali. */
function showRepair() {
  stopped = true;
  clearTimeout(reconnectTimer);
  disposeTerminal();
  openId = null;
  listSig = null;
  document.querySelector(".banner")?.remove();
  app.replaceChildren(pairScreen(t("remote.repair")));
}

function handle(msg: ServerMsg) {
  switch (msg.type) {
    case "snapshot":
      snapshot = msg.snapshot;
      { // Koncepty zatvorených sessions netreba držať.
        const drafts = loadDrafts();
        const kept = pruneDrafts(drafts, snapshot.sessions.map((x) => x.id));
        if (Object.keys(kept).length !== Object.keys(drafts).length) saveDrafts(kept);
      }
      // Ponuka sa prekreslí, len keď sa zmenila (napr. ⏸ pri session, ktorá už skončila);
      // desktop posiela snímky aj niekoľkokrát za sekundu a ponuka by sa zavrela pod rukou.
      refreshSheet();
      setLang(snapshot.language);
      document.documentElement.lang = snapshot.language;
      // Prekreslenie by zahodilo ťahaný riadok; zoznam sa prekreslí po pustení.
      if (drag) renderAfterDrag = true;
      else render();
      openPending();
      if (snapshot.pushKey !== pushKeySeen) { pushKeySeen = snapshot.pushKey; void syncPush(); }
      break;
    case "history":
      if (msg.id === openId && term) {
        term.reset();
        term.write(msg.data);
      }
      break;
    case "output":
      if (msg.id === openId) term?.write(msg.data);
      break;
    case "chat":
      if (msg.id === openId && mode === "chat") appendChat(msg.items, msg.reset);
      break;
    case "error":
      // Chat sa nedá čítať (napr. konverzácia ešte nemá súbor): ostáva terminál.
      if (msg.code === "remote.chatUnavailable" && msg.id === openId && mode === "chat") {
        setMode("terminal");
        break;
      }
      showToast(errorText(msg.code), "error");
      break;
    case "imageAttached":
      if (msg.id === openId) showToast(t("remote.imageAttached"));
      break;
  }
}

/** Oznámenie je žlté; červené len chyby, aby úspech (napr. vložený obrázok) nevyzeral ako pád. */
function showToast(text: string, kind: "info" | "error" = "info") {
  document.querySelector(".toast")?.remove();
  const el = h("div", kind === "error" ? "toast error" : "toast", text);
  el.setAttribute("role", "alert");
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 4000);
}

function renderBanner() {
  if (stopped) return;
  let banner = document.querySelector<HTMLElement>(".banner");
  if (connected) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = h("div", "banner");
    banner.setAttribute("role", "status");
    document.body.prepend(banner);
  }
  banner.textContent = t("remote.disconnected");
}

function render() {
  if (openId) {
    const s = snapshot?.sessions.find((x) => x.id === openId);
    // Session zmizla zo snímku: späť na zoznam.
    if (!s) return closeSession();
    updateHeader(s);
  }
  renderList();
}

function mount() {
  if (listEl.parentElement !== app || paneEl.parentElement !== app) app.replaceChildren(listEl, paneEl);
  app.classList.toggle("open", openId !== null);
}

function statusOf(session: RemoteSession) {
  return session.running ? session.status : "exited";
}

function statusDot(session: RemoteSession) {
  const dot = h("span", `dot ${statusOf(session)}`);
  dot.setAttribute("aria-hidden", "true");
  return dot;
}

function statusLabel(session: RemoteSession) {
  return t(`status.${statusOf(session)}` as Key);
}

// Riadky zoznamu podľa id; pri zmene stavu sa mení len text a trieda, nie prvky.
const rowEls = new Map<string, { row: HTMLElement; dot: HTMLElement; title: HTMLElement; status: HTMLElement }>();
/** Bodka pri zbalenom projekte: niektorá jeho session čaká na teba. */
const groupDots = new Map<string, HTMLElement>();
let listSig: string | null = null;

// Zbalené projekty si pamätá telefón (nezávisle od desktopu).
const collapsed = new Set<string>(loadCollapsed());
function loadCollapsed(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}
function toggleProject(id: string) {
  if (!collapsed.delete(id)) collapsed.add(id);
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed])); } catch { /* súkromný režim */ }
  renderList();
}

function listSignature(): string {
  if (!snapshot) return "";
  return snapshot.projects
    .map((p) => `${p.id}:${p.name}:${collapsed.has(p.id) ? "-" : "+"}${showHidden.has(p.id) ? "h" : ""}:`
      + snapshot!.sessions.filter((s) => s.projectId === p.id).map((s) => `${s.id}${s.hidden ? "~" : ""}`).join(","))
    .join("|");
}

function fillGroupDots() {
  for (const [id, dot] of groupDots) {
    dot.hidden = !snapshot?.sessions.some((s) => s.projectId === id && statusOf(s) === "needs-you");
  }
}

function fillRow(s: RemoteSession) {
  const r = rowEls.get(s.id);
  if (!r) return;
  r.row.className = `row${s.running ? "" : " dim"}${s.hidden ? " is-hidden" : ""}${s.id === openId ? " active" : ""}`;
  r.dot.className = `dot ${statusOf(s)}`;
  r.title.textContent = s.title;
  r.status.textContent = statusLabel(s);
}

function renderList() {
  // Prestavenie zoznamu by zahodilo ťahaný úchyt; prekreslí sa po pustení.
  if (drag) { renderAfterDrag = true; return; }
  mount();
  const sig = listSignature();
  if (listSig === sig) {
    for (const s of snapshot?.sessions ?? []) fillRow(s);
    fillGroupDots();
    return;
  }
  const oldScroll = listEl.scrollTop;
  rowEls.clear();
  groupDots.clear();
  listSig = sig;
  const root = listEl;
  const top = h("div", "list-head");
  bellEl = h("button", "bell");
  bellEl.type = "button";
  bellEl.onclick = () => void togglePush();
  top.append(h("h1", "list-title", t("remote.title")), bellEl);
  root.replaceChildren(top);
  renderBell();
  if (!snapshot || !snapshot.projects.length) {
    root.append(h("p", "empty", t("remote.empty")));
  } else {
    for (const p of snapshot.projects) {
      const sessions = snapshot.sessions.filter((s) => s.projectId === p.id);
      const isCollapsed = collapsed.has(p.id);
      const head = h("h2", "project");
      const toggle = h("button", "project-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(!isCollapsed));
      toggle.append(h("span", "chevron", isCollapsed ? "▸" : "▾"), h("span", "project-name", p.name));
      if (isCollapsed) {
        toggle.append(h("span", "project-count", String(sessions.length)));
        const dot = h("span", "dot needs-you");
        dot.setAttribute("aria-hidden", "true");
        toggle.append(dot);
        groupDots.set(p.id, dot);
      }
      toggle.onclick = () => toggleProject(p.id);
      const add = h("button", "project-add", "+");
      add.type = "button";
      add.title = t("remote.newSession");
      add.setAttribute("aria-label", `${t("remote.newSession")}: ${p.name}`);
      add.onclick = () => showSheet(() => {
        const project = snapshot?.projects.find((x) => x.id === p.id);
        if (!project) return null;
        const closed = (snapshot?.closed ?? []).filter((c) => c.projectId === p.id);
        return {
          title: `${t("remote.newSession")} · ${project.name}`,
          actions: [
            ...(["claude", "codex"] as const).map((provider) => ({
              icon: "+",
              label: provider === "claude" ? "Claude" : "Codex",
              run: () => {
                const id = crypto.randomUUID();
                pendingOpen = id;
                send({ type: "create", id, project: p.id, provider });
              },
            })),
            { icon: "🕘", label: t("session.history", { n: closed.length }), run: () => showHistory(p.id, project.name) },
          ],
        };
      });
      head.dataset.id = p.id;
      head.append(toggle, dragHandle(head, "project", p.id), add);
      root.append(head);
      if (isCollapsed) continue;
      // Ako v sidebare: skryté sú na svojom mieste, len keď ich používateľ rozbalí.
      const hiddenCount = sessions.filter((s) => s.hidden).length;
      const showingHidden = showHidden.has(p.id);
      for (const s of sessions) {
        if (s.hidden && !showingHidden) continue;
        const row = h("button", "row");
        row.type = "button";
        row.dataset.id = s.id;
        row.dataset.project = p.id;
        const text = h("span", "row-text");
        const title = h("span", "row-title");
        const status = h("span", "row-status");
        const dot = h("span", "dot");
        dot.setAttribute("aria-hidden", "true");
        text.append(title, status);
        row.append(dot, text, dragHandle(row, "session", s.id, p.id));
        row.onclick = () => openSession(s.id);
        onLongPress(row, s.id);
        root.append(row);
        rowEls.set(s.id, { row, dot, title, status });
        fillRow(s);
      }
      if (hiddenCount) {
        const more = h("button", "hidden-toggle", t(showingHidden ? "sidebar.collapseHidden" : "sidebar.hiddenCount", { n: hiddenCount }));
        more.type = "button";
        more.setAttribute("aria-expanded", String(showingHidden));
        more.onclick = () => {
          if (!showHidden.delete(p.id)) showHidden.add(p.id);
          renderList();
        };
        root.append(more);
      }
    }
  }
  fillGroupDots();
  root.scrollTop = oldScroll;
}

/** Ako ⏸ a ↻ na desktope; pozastavenie pracujúceho agenta treba potvrdiť. */
function sessionActions(s: RemoteSession): { icon: string; label: string; run: () => void }[] {
  if (s.canPause) {
    return [{
      icon: "⏸",
      label: t("session.pause"),
      run: () => {
        if (s.status === "working" && !confirm(t("pause.body", { title: s.title }))) return;
        send({ type: "pause", id: s.id });
      },
    }];
  }
  if (!s.running) return [{ icon: "↻", label: t("session.restart"), run: () => send({ type: "start", id: s.id }) }];
  return [];
}

/** Celá ponuka session: pauza/spustenie, premenovanie, skrytie a zatvorenie (session ide do histórie). */
function menuActions(s: RemoteSession): { icon: string; label: string; run: () => void }[] {
  return [
    ...sessionActions(s),
    {
      icon: "✎",
      label: t("session.rename"),
      run: () => {
        const title = prompt(t("session.rename"), s.title)?.trim();
        if (title && title !== s.title) send({ type: "rename", id: s.id, title });
      },
    },
    { icon: "👁", label: t(s.hidden ? "session.unhide" : "session.hide"), run: () => send({ type: "hide", id: s.id, hidden: !s.hidden }) },
    {
      icon: "✕",
      label: t("common.close"),
      run: () => {
        if (s.running && !confirm(t("close.body", { title: s.title }))) return;
        send({ type: "close", id: s.id });
      },
    },
  ];
}

/** Nedávno zatvorené sessions projektu; ťuknutie ju vráti do zoznamu, spustí a otvorí. */
function showHistory(projectId: string, projectName: string) {
  const closedOf = () => (snapshot?.closed ?? []).filter((c) => c.projectId === projectId);
  if (!closedOf().length) return showToast(t("remote.historyEmpty"));
  showSheet(() => {
    const closed = closedOf();
    if (!closed.length) return null;
    return {
      title: `${t("session.history", { n: closed.length })} · ${projectName}`,
      actions: closed.map((c) => ({
        icon: "↺",
        label: c.title,
        run: () => {
          pendingOpen = c.id;
          send({ type: "restore", id: c.id });
        },
      })),
    };
  });
}

interface SheetContent { title: string; actions: { icon: string; label: string; run: () => void }[] }

/** Obsah otvorenej ponuky z aktuálneho snímku; `null`, keď už nemá zmysel (session skončila). */
let sheetContent: (() => SheetContent | null) | null = null;
let sheetSig = "";

function closeSheet() {
  sheetContent = null;
  document.querySelector(".sheet-backdrop")?.remove();
}

/** Ponuka po podržaní riadku (alebo pravom kliknutí), aj z ⋯ v hlavičke. */
function openSheet(id: string) {
  showSheet(() => {
    const s = snapshot?.sessions.find((x) => x.id === id);
    return s ? { title: s.title, actions: menuActions(s) } : null;
  });
}

const sheetSignature = (c: SheetContent) => JSON.stringify([c.title, c.actions.map((a) => a.icon + a.label)]);

function showSheet(content: () => SheetContent | null) {
  closeSheet();
  const c = content();
  if (!c) return;
  sheetContent = content;
  drawSheet(c);
}

/** Po novom snímku: rovnakú ponuku nechať tak, zmenenú prekresliť, neplatnú zavrieť. */
function refreshSheet() {
  if (!sheetContent) return;
  const c = sheetContent();
  if (!c) closeSheet();
  else if (sheetSignature(c) !== sheetSig) drawSheet(c);
}

function drawSheet(c: SheetContent) {
  document.querySelector(".sheet-backdrop")?.remove();
  sheetSig = sheetSignature(c);
  const backdrop = h("div", "sheet-backdrop");
  const sheet = h("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.append(h("div", "sheet-title", c.title));
  c.actions.forEach((a, i) => {
    const b = h("button", "sheet-item", `${a.icon}  ${a.label}`);
    b.type = "button";
    // Akcia z najnovšieho snímku: rovnaký podpis znamená rovnakú položku na tom istom mieste.
    b.onclick = () => { const run = sheetContent?.()?.actions[i]?.run ?? a.run; closeSheet(); run(); };
    sheet.append(b);
  });
  const cancel = h("button", "sheet-item sheet-cancel", t("common.cancel"));
  cancel.type = "button";
  cancel.onclick = closeSheet;
  sheet.append(cancel);
  backdrop.onclick = (e) => { if (e.target === backdrop) closeSheet(); };
  backdrop.append(sheet);
  document.body.append(backdrop);
}

const LONG_PRESS_MS = 500;

/** Podržanie otvorí ponuku a nasledujúci klik session neotvorí. */
function onLongPress(row: HTMLElement, id: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired = false;
  let x = 0, y = 0;
  const cancel = () => clearTimeout(timer);
  row.addEventListener("pointerdown", (e) => {
    fired = false;
    x = e.clientX; y = e.clientY;
    cancel();
    timer = setTimeout(() => { fired = true; openSheet(id); }, LONG_PRESS_MS);
  });
  row.addEventListener("pointermove", (e) => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel(); });
  row.addEventListener("pointerup", cancel);
  row.addEventListener("pointercancel", cancel);
  // Android a myš: kontextové menu; vlastná ponuka namiesto systémovej.
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    cancel();
    fired = true;
    openSheet(id);
  });
  row.addEventListener("click", (e) => {
    if (!fired) return;
    fired = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
}

/** Rozbalené skryté sessions podľa projektu; ako v sidebare sa nepamätajú. */
const showHidden = new Set<string>();

type DragKind = "project" | "session";
interface Drag {
  kind: DragKind;
  id: string;
  /** Session sa presúva len v rámci svojho projektu. */
  projectId?: string;
  el: HTMLElement;
  handle: HTMLElement;
  pointerId: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
  target: { to: string; after: boolean } | null;
  line: HTMLElement;
  frame: number;
}
let drag: Drag | null = null;
/** Snímok prišiel počas ťahania; zoznam sa prekreslí po pustení. */
let renderAfterDrag = false;
/** Klik po ťahaní neotvorí session ani nezbalí projekt. */
let swallowClick = false;
const DRAG_START_PX = 4;
const EDGE_PX = 48;
const EDGE_STEP_PX = 8;
/** Klik, ktorý prehliadač pošle hneď po pustení; neskorší klik (napr. Enter v poli) už nepohltí. */
const SWALLOW_MS = 300;

addEventListener("pointerdown", () => { swallowClick = false; }, true);
addEventListener("click", (e) => {
  if (!swallowClick) return;
  swallowClick = false;
  e.stopPropagation();
  e.preventDefault();
}, true);

/** Úchyt `⋮⋮`: len za neho sa ťahá, takže scroll a podržanie riadku (ponuka) ostávajú. */
function dragHandle(el: HTMLElement, kind: DragKind, id: string, projectId?: string): HTMLElement {
  const handle = h("span", "handle", "⋮⋮");
  handle.title = t("remote.reorder");
  handle.setAttribute("aria-hidden", "true");
  handle.addEventListener("pointerdown", (e) => startDrag(e, el, handle, kind, id, projectId));
  // Ťuknutie na úchyt bez ťahania nič neotvorí.
  handle.addEventListener("click", (e) => { e.stopPropagation(); e.preventDefault(); });
  handle.addEventListener("contextmenu", (e) => { e.stopPropagation(); e.preventDefault(); });
  return handle;
}

function startDrag(e: PointerEvent, el: HTMLElement, handle: HTMLElement, kind: DragKind, id: string, projectId?: string) {
  if (drag || e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  handle.setPointerCapture(e.pointerId);
  const line = h("div", "drop-line");
  drag = { kind, id, projectId, el, handle, pointerId: e.pointerId, startY: e.clientY, x: e.clientX, y: e.clientY, started: false, target: null, line, frame: 0 };
  // Na okne, nie na úchyte: pustenie musí ťahanie ukončiť, aj keby úchyt medzitým zmizol.
  addEventListener("pointermove", onDragMove, true);
  addEventListener("pointerup", onDragEnd, true);
  addEventListener("pointercancel", onDragCancel, true);
}

function onDragMove(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (!drag.started) {
    if (Math.abs(drag.y - drag.startY) < DRAG_START_PX) return;
    drag.started = true;
    drag.el.classList.add("dragging");
    document.body.classList.add("drag-active");
    document.body.append(drag.line);
    drag.frame = requestAnimationFrame(dragFrame);
  }
  updateDropTarget();
}

/** Pri kraji zoznamu ho posúva, aj keď prst stojí. */
function dragFrame() {
  if (!drag) return;
  const r = listEl.getBoundingClientRect();
  if (drag.y < r.top + EDGE_PX) listEl.scrollTop -= EDGE_STEP_PX;
  else if (drag.y > r.bottom - EDGE_PX) listEl.scrollTop += EDGE_STEP_PX;
  updateDropTarget();
  drag.frame = requestAnimationFrame(dragFrame);
}

/** Projekt zaberá hlavičku aj svoje sessions (až po ďalší projekt); session len svoj riadok. */
function dropBoxes(d: Drag): { id: string; top: number; bottom: number }[] {
  if (d.kind === "session") {
    return [...listEl.querySelectorAll<HTMLElement>(`.row[data-project="${CSS.escape(d.projectId ?? "")}"]`)]
      .map((row) => { const r = row.getBoundingClientRect(); return { id: row.dataset.id!, top: r.top, bottom: r.bottom }; });
  }
  const heads = [...listEl.querySelectorAll<HTMLElement>(".project[data-id]")];
  const end = listEl.lastElementChild?.getBoundingClientRect().bottom ?? 0;
  return heads.map((head, i) => ({
    id: head.dataset.id!,
    top: head.getBoundingClientRect().top,
    bottom: i + 1 < heads.length ? heads[i + 1]!.getBoundingClientRect().top : end,
  }));
}

function updateDropTarget() {
  if (!drag) return;
  const boxes = dropBoxes(drag);
  const list = listEl.getBoundingClientRect();
  // Mimo zoznamu (napr. nad otvorenou session vedľa neho) sa nič nepresunie.
  const inside = drag.x >= list.left && drag.x <= list.right;
  drag.target = inside ? dropTarget(boxes, drag.y, drag.id) : null;
  const box = drag.target && boxes.find((b) => b.id === drag!.target!.to);
  if (!box) { drag.line.hidden = true; return; }
  drag.line.hidden = false;
  drag.line.style.top = `${(drag.target!.after ? box.bottom : box.top) - 1}px`;
  drag.line.style.left = `${list.left}px`;
  drag.line.style.width = `${list.width}px`;
}

function onDragEnd(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = endDrag();
  if (!d.started) return;
  swallowClick = true;
  setTimeout(() => { swallowClick = false; }, SWALLOW_MS);
  if (d.target) applyMove(d.kind, d.id, d.target);
}

function onDragCancel(e: PointerEvent) {
  if (drag && e.pointerId === drag.pointerId) endDrag();
}

function endDrag(): Drag {
  const d = drag!;
  drag = null;
  cancelAnimationFrame(d.frame);
  removeEventListener("pointermove", onDragMove, true);
  removeEventListener("pointerup", onDragEnd, true);
  removeEventListener("pointercancel", onDragCancel, true);
  d.line.remove();
  d.el.classList.remove("dragging");
  document.body.classList.remove("drag-active");
  if (renderAfterDrag) {
    renderAfterDrag = false;
    render();
  }
  return d;
}

/** Poradie sa zmení hneď; desktop ho uloží a ďalší snímok ho potvrdí. */
function applyMove(kind: DragKind, id: string, target: { to: string; after: boolean }) {
  if (!snapshot) return;
  const same = (a: { id: string }[], b: { id: string }[]) => a.length === b.length && a.every((x, i) => x.id === b[i]!.id);
  if (kind === "project") {
    const next = reorder(snapshot.projects, id, target.to, target.after);
    if (same(next, snapshot.projects)) return;
    snapshot.projects = next;
  } else {
    const next = reorder(snapshot.sessions, id, target.to, target.after);
    if (same(next, snapshot.sessions)) return;
    snapshot.sessions = next;
  }
  send({ type: kind === "project" ? "moveProject" : "moveSession", id, to: target.to, after: target.after });
  renderList();
}

function updateHeader(s: RemoteSession) {
  const project = snapshot?.projects.find((p) => p.id === s.projectId)?.name ?? "";
  const title = paneEl.querySelector(".head-title");
  const status = paneEl.querySelector(".head-status");
  if (title) title.textContent = project ? `${project} / ${s.title}` : s.title;
  if (status) status.replaceChildren(statusDot(s), document.createTextNode(statusLabel(s)));
  const tabs = paneEl.querySelector<HTMLElement>(".tabs");
  if (tabs) {
    tabs.hidden = !s.chat;
    for (const b of tabs.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-selected", String(b.dataset.mode === mode));
  }
  // Konverzácia sa zmenila tak, že chat už nemá zdroj: zostane terminál.
  if (!s.chat && mode === "chat") setMode("terminal");
  const asking = refreshQuestions(s);
  const notice = paneEl.querySelector<HTMLElement>(".notice");
  if (notice) notice.hidden = asking || !(mode === "chat" && statusOf(s) === "needs-you");
  const more = { icon: "⋯", label: t("remote.more"), run: () => openSheet(s.id) };
  paneEl.querySelector(".head-actions")?.replaceChildren(...[...sessionActions(s), more].map((a) => {
    const b = h("button", "head-action", a.icon);
    b.type = "button";
    b.title = a.label;
    b.setAttribute("aria-label", a.label);
    b.onclick = a.run;
    return b;
  }));
}

/** Terminál chce odber, ale ešte nemal rozmery (skrytý panel); pošle sa pri prvom resize. */
let pendingSubscribe = false;

function subscribe(id: string) {
  const d = fit?.proposeDimensions();
  pendingSubscribe = !d || isNaN(d.cols) || isNaN(d.rows);
  if (!d || pendingSubscribe) return;
  send({ type: "subscribe", id, cols: d.cols, rows: d.rows });
}

function sendResize() {
  if (!openId || !term || !fit) return;
  const d = fit.proposeDimensions();
  if (!d || isNaN(d.cols) || isNaN(d.rows)) return;
  if (d.cols !== term.cols || d.rows !== term.rows) term.resize(d.cols, d.rows);
  if (pendingSubscribe) {
    if (!document.hidden) subscribe(openId);
    return;
  }
  send({ type: "resize", id: openId, cols: d.cols, rows: d.rows });
}

function openSession(id: string) {
  const s = snapshot?.sessions.find((x) => x.id === id);
  if (!s || id === openId) return;
  // Prepnutie na širokej obrazovke: predchádzajúcu session prestaneme sledovať.
  detach();
  openId = id;
  const view = h("div", "session");

  const head = h("header", "head");
  const back = h("button", "back", `‹ ${t("remote.back")}`);
  back.type = "button";
  back.onclick = closeSession;
  head.append(back, h("div", "head-title"), h("div", "head-status"), h("div", "head-actions"));

  const tabs = h("div", "tabs");
  tabs.setAttribute("role", "tablist");
  for (const m of ["chat", "terminal"] as const) {
    const b = h("button", "tab", t(m === "chat" ? "remote.tabChat" : "remote.tabTerminal"));
    b.type = "button";
    b.dataset.mode = m;
    b.setAttribute("role", "tab");
    b.onclick = () => setMode(m);
    tabs.append(b);
  }

  // Agent čaká na voľbu alebo povolenie, ktoré chat neukáže.
  const notice = h("div", "notice");
  notice.hidden = true;
  const noticeBtn = h("button", "notice-btn", t("remote.openTerminal"));
  noticeBtn.type = "button";
  noticeBtn.onclick = () => setMode("terminal");
  notice.append(h("span", "", t("remote.chatNeedsYou")), noticeBtn);

  const body = h("div", "body");
  const keys = h("div", "keys");

  const form = h("form", "compose");
  const input = h("input", "text");
  input.type = "text";
  input.placeholder = t("remote.placeholder");
  input.enterKeyHint = "send";
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  // Rozpísaná správa ostane po prepnutí session aj keď prehliadač stránku medzitým načíta znova.
  input.value = loadDrafts()[id] ?? "";
  input.addEventListener("input", () => saveDrafts(withDraft(loadDrafts(), id, input.value)));
  const sendBtn = h("button", "send", t("remote.send"));
  sendBtn.type = "submit";
  // Obrázok: agent dostane cestu k nemu ako pri pretiahnutí súboru; text a Enter pošle používateľ.
  const file = h("input");
  file.type = "file";
  file.accept = "image/*";
  file.hidden = true;
  const attachImage = (picked: Blob) => {
    showToast(t("remote.imageSending"));
    jpegBase64(picked)
      .then((data) => send({ type: "image", id, data }))
      .catch(() => showToast(errorText("remote.imageInvalid"), "error"));
  };
  file.onchange = () => {
    const picked = file.files?.[0];
    file.value = "";
    if (picked) attachImage(picked);
  };
  const attach = h("button", "attach", "+");
  attach.type = "button";
  attach.title = t("remote.attachImage");
  attach.setAttribute("aria-label", t("remote.attachImage"));
  attach.onclick = () => file.click();
  // Vložený obrázok (Ctrl+V / Vložiť) ide rovnako ako cez +; text zo schránky sa vloží normálne.
  input.addEventListener("paste", (e) => {
    const image = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!image) return;
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    attachImage(image);
  });
  // Na PC aj pretiahnutím obrázka do okna session.
  view.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
  view.addEventListener("drop", (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return;
    // Iný súbor nesmie prehliadač otvoriť namiesto stránky.
    e.preventDefault();
    const image = files.find((f) => f.type.startsWith("image/"));
    if (image) attachImage(image);
    else showToast(errorText("remote.imageInvalid"), "error");
  });
  form.append(file, attach, input, sendBtn);
  form.onsubmit = (e) => {
    e.preventDefault();
    // The desktop pastes the text and presses Enter until the agent starts; empty text sends only Enter.
    send({ type: "submit", id, text: input.value });
    showPending(input.value);
    input.value = "";
    saveDrafts(withDraft(loadDrafts(), id, ""));
    if (chatEl) chatEl.scrollTop = chatEl.scrollHeight;
  };

  view.append(head, tabs, body, notice, keys, form);
  paneEl.replaceChildren(view);
  mode = s.chat ? "chat" : "terminal";
  // Najprv zobraziť panel (na úzkej obrazovke je dovtedy skrytý), potom merať terminál.
  renderList();
  mountBody();
  updateHeader(s);
}

/** Server prijme JPEG do 1,5 MiB: obrázok sa zmenšuje, kým sa nezmestí. */
const IMAGE_LIMIT = 1_400_000;
async function jpegBase64(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    for (const [side, quality] of [[2000, 0.85], [1600, 0.8], [1280, 0.75], [1024, 0.7], [800, 0.6]]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) break;
      // Priehľadnosť (PNG) na bielom pozadí, nie čiernom.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
      if (blob && blob.size <= IMAGE_LIMIT) {
        const url = await new Promise<string>((done, fail) => {
          const r = new FileReader();
          r.onload = () => done(String(r.result));
          r.onerror = () => fail(r.error);
          r.readAsDataURL(blob);
        });
        return url.slice(url.indexOf(",") + 1);
      }
    }
  } finally {
    bitmap.close();
  }
  throw new Error("image too large");
}

/** Obsah podľa režimu: chat alebo terminál, a k nemu klávesy. */
function mountBody() {
  const id = openId;
  const body = paneEl.querySelector<HTMLElement>(".body");
  const keys = paneEl.querySelector<HTMLElement>(".keys");
  if (!id || !body || !keys) return;
  // V chate stačí Esc (prerušenie); šípky a Tab patria k terminálu.
  keys.replaceChildren(...REMOTE_KEYS.filter((k) => mode === "terminal" || k.id === "esc").map((k) => {
    const b = h("button", "key", t(`remote.keys.${k.id}` as Key));
    b.type = "button";
    // mousedown nesmie zobrať fokus poľu, inak sa zavrie klávesnica
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => send({ type: "input", id, data: k.seq });
    return b;
  }));
  // V chate skratka na zhrnutie konverzácie; príkaz sa napíše ako z klávesnice, aby ho agent spoznal.
  const s = snapshot?.sessions.find((x) => x.id === id);
  if (mode === "chat" && (s?.provider === "claude" || s?.provider === "codex")) {
    const b = h("button", "key", "/compact");
    b.type = "button";
    b.title = t("remote.compact");
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => {
      send({ type: "submit", id, text: "/compact", typed: true });
      showPending("/compact");
    };
    keys.append(b);
  }
  if (mode === "chat") {
    chatEl = h("div", "chat");
    chatEl.setAttribute("role", "log");
    chatEl.append(h("p", "chat-empty", t("remote.chatEmpty")));
    body.replaceChildren(chatEl);
  } else {
    const host = h("div", "term");
    body.replaceChildren(host);
    term = new Terminal({
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, monospace',
      fontSize: 13,
      scrollback: 5000,
      allowProposedApi: true,
      disableStdin: true,
      theme: { background: "#111317", foreground: "#e6e8ee", cursor: "#7cc4ff", selectionBackground: "#2d3a52" },
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new UnicodeGraphemesAddon());
    term.open(host);
    fit.fit();
    resizeObserver = new ResizeObserver(() => sendResize());
    resizeObserver.observe(host);
  }
  if (!document.hidden) attach();
}

function setMode(next: Mode) {
  if (!openId || next === mode) return;
  detach();
  mode = next;
  mountBody();
  const s = snapshot?.sessions.find((x) => x.id === openId);
  if (s) updateHeader(s);
}

/** Začne sledovať otvorenú session podľa režimu (aj po znovupripojení či návrate na stránku). */
function attach() {
  if (!openId) return;
  if (mode === "chat") send({ type: "chatOpen", id: openId });
  else subscribe(openId);
}

/** Prestane sledovať otvorenú session a uvoľní terminál. */
function detach() {
  if (openId) send(mode === "chat" ? { type: "chatClose", id: openId } : { type: "unsubscribe", id: openId });
  pendingSubscribe = false;
  disposeTerminal();
  chatEl = null;
}

function disposeTerminal() {
  resizeObserver?.disconnect();
  resizeObserver = null;
  term?.dispose();
  term = null;
  fit = null;
}

function closeSession() {
  detach();
  openId = null;
  paneEl.replaceChildren(h("p", "pane-empty", t("remote.pick")));
  renderList();
}

function appendChat(items: ChatItem[], reset: boolean) {
  const el = chatEl;
  if (!el) return;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  // Celý chat odznova (aj po návrate na stránku): kto čítal vyššie, ostane pri svojej správe.
  const oldTop = el.scrollTop;
  const before = reset && !atBottom ? chatBoxes(el) : null;
  const pending = [...el.querySelectorAll<HTMLElement>(".msg.pending")];
  if (reset) el.replaceChildren();
  if (items.length || pending.length) el.querySelector(".chat-empty")?.remove();
  else if (reset) el.append(h("p", "chat-empty", t("remote.chatEmpty")));
  for (const item of items) {
    el.append(safeChatItem(item));
    // Agent správu zapísal: dočasná bublina (rovnaký text, inak najstaršia) už netreba.
    if (item.role === "user" && pending.length) {
      const i = pending.findIndex((p) => p.textContent === item.text.trim());
      pending.splice(i < 0 ? 0 : i, 1)[0]!.remove();
    }
  }
  // Ešte nezapísané správy ostávajú na konci.
  el.append(...pending);
  while (el.childElementCount > CHAT_DOM_LIMIT) el.firstElementChild?.remove();
  if (before) el.scrollTop = keepScroll(before, oldTop, chatBoxes(el)) ?? el.scrollHeight;
  else if (reset || atBottom) el.scrollTop = el.scrollHeight;
  const s = snapshot?.sessions.find((x) => x.id === openId);
  if (s) updateHeader(s);
}

/** Správy chatu v súradniciach obsahu pre `keepScroll`. */
function chatBoxes(el: HTMLElement): ChatBox[] {
  const origin = el.getBoundingClientRect().top - el.scrollTop;
  return [...el.children].map((c) => {
    const r = c.getBoundingClientRect();
    return { text: c.textContent ?? "", top: r.top - origin, bottom: r.bottom - origin };
  });
}

/** Odoslaná správa sa ukáže hneď, kým ju agent nezapíše do konverzácie (napr. /compact trvá). */
function showPending(text: string) {
  const el = chatEl;
  if (!el || !text.trim()) return;
  el.querySelector(".chat-empty")?.remove();
  const row = h("div", "msg user pending");
  row.append(h("div", "bubble", text.trim()));
  el.append(row);
  el.scrollTop = el.scrollHeight;
}

/**
 * Na otázku sa dá odpovedať, len kým je posledná v chate a agent čaká. Vráti, či je taká otázka.
 */
function refreshQuestions(s: RemoteSession): boolean {
  const last = chatEl?.lastElementChild;
  let asking = false;
  for (const card of chatEl?.querySelectorAll<HTMLElement>(".question") ?? []) {
    const active = card === last && statusOf(s) === "needs-you" && !card.dataset.answered;
    if (active) asking = true;
    for (const b of card.querySelectorAll("button")) b.disabled = !active;
  }
  return mode === "chat" && asking;
}

/** Ťuknutie na možnosť: v termináli šípky dole na ňu a Enter, s pauzami, aby ich agent spracoval po jednom. */
function answer(card: HTMLElement, index: number, button: HTMLButtonElement) {
  const id = openId;
  if (!id || card.dataset.answered) return;
  card.dataset.answered = "1";
  button.classList.add("chosen");
  for (const b of card.querySelectorAll("button")) b.disabled = true;
  optionKeys(index).forEach((data, i) => setTimeout(() => send({ type: "input", id, data }), i * 150));
}

/** Správa, ktorú sa nepodarí vykresliť, ostane ako obyčajný text, nezastaví zvyšok chatu. */
function safeChatItem(item: ChatItem): HTMLElement {
  try {
    return chatItem(item);
  } catch {
    const row = h("div", `msg ${item.role}`);
    row.append(h("div", item.role === "user" ? "bubble" : "plain", item.text));
    return row;
  }
}

function chatItem(item: ChatItem): HTMLElement {
  if (item.role === "user") {
    const row = h("div", "msg user");
    row.append(h("div", "bubble", item.text));
    return row;
  }
  if (item.role === "tool" && item.options) {
    const card = h("div", "msg question");
    card.append(h("div", "question-text", item.text));
    const options = h("div", "question-options");
    item.options.forEach((label, i) => {
      const b = h("button", "option", label);
      b.type = "button";
      b.disabled = true;
      b.onclick = () => answer(card, i, b);
      options.append(b);
    });
    card.append(options);
    return card;
  }
  if (item.role === "tool") {
    const row = h("div", "msg tool");
    row.append(h("span", "tool-name", `⚙ ${item.name ?? ""}`), h("span", "tool-text", item.text));
    return row;
  }
  const row = h("div", "msg assistant md");
  row.append(...parseMarkdown(item.text).map(blockNode));
  return row;
}

function blockNode(b: Block): HTMLElement {
  switch (b.t) {
    case "h": return withInline(h(`h${Math.min(b.level + 2, 6)}` as "h3"), b.c);
    case "p": return withInline(h("p"), b.c);
    case "code": {
      const pre = h("pre");
      pre.append(h("code", "", b.v));
      return pre;
    }
    case "list": {
      const list = h(b.ordered ? "ol" : "ul");
      if (b.ordered && b.start !== 1) (list as HTMLOListElement).start = b.start;
      for (const item of b.items) list.append(withInline(h("li"), item));
      return list;
    }
    case "quote": {
      const q = h("blockquote");
      q.append(...b.c.map(blockNode));
      return q;
    }
    case "table": {
      const wrap = h("div", "table-wrap");
      const table = h("table");
      const head = h("tr");
      for (const c of b.head) head.append(withInline(h("th"), c));
      const thead = h("thead");
      thead.append(head);
      const tbody = h("tbody");
      for (const r of b.rows) {
        const tr = h("tr");
        for (const c of r) tr.append(withInline(h("td"), c));
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      return wrap;
    }
    case "hr": return h("hr");
  }
}

function withInline<E extends HTMLElement>(e: E, parts: Inline[]): E {
  e.append(...parts.map(inlineNode));
  return e;
}

function inlineNode(p: Inline): Node {
  switch (p.t) {
    case "text": return document.createTextNode(p.v);
    case "code": return h("code", "", p.v);
    case "b": return withInline(h("strong"), p.c);
    case "i": return withInline(h("em"), p.c);
    case "a": {
      const a = withInline(h("a"), p.c);
      a.href = p.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      return a;
    }
  }
}

// Upozornenia: service worker zobrazí správu, ktorú desktop pošle cez push službu prehliadača.
let bellEl: HTMLButtonElement | null = null;
let pushOn = false;
let pushBusy = false;
let pushKeySeen: string | undefined;
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let registration: Promise<ServiceWorkerRegistration> | null = null;
function worker(): Promise<ServiceWorkerRegistration> {
  registration ??= navigator.serviceWorker.register("/remote-sw.js").then(() => navigator.serviceWorker.ready);
  return registration;
}

function renderBell() {
  if (!bellEl) return;
  bellEl.hidden = !snapshot?.pushKey;
  bellEl.textContent = pushOn ? "🔔" : "🔕";
  bellEl.disabled = pushBusy;
  const label = t(pushOn ? "remote.pushDisable" : "remote.pushEnable");
  bellEl.title = label;
  bellEl.setAttribute("aria-label", label);
  bellEl.setAttribute("aria-pressed", String(pushOn));
}

function sendSubscription(sub: PushSubscription) {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) return;
  send({ type: "pushSubscribe", endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth });
}

/** Odber patrí kľúču desktopu; po pripojení ho desktop dostane znova (napr. po novom spárovaní). */
async function syncPush() {
  if (!pushSupported || !snapshot?.pushKey || Notification.permission !== "granted") {
    pushOn = false;
    renderBell();
    return;
  }
  try {
    const reg = await worker();
    let sub = await reg.pushManager.getSubscription();
    const key = sub?.options.applicationServerKey;
    // Desktop má nový kľúč (napr. obnovený stav): starý odber by push služba odmietla.
    if (sub && key && b64url(new Uint8Array(key)) !== snapshot.pushKey) {
      await sub.unsubscribe();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(snapshot.pushKey) });
    }
    pushOn = !!sub;
    if (sub) sendSubscription(sub);
  } catch {
    pushOn = false;
  }
  renderBell();
}

async function togglePush() {
  const key = snapshot?.pushKey;
  if (!key || pushBusy) return;
  if (!pushSupported) {
    if (appleMobile) showInstallHint();
    else showToast(t("remote.pushUnsupported"));
    return;
  }
  pushBusy = true;
  renderBell();
  try {
    const reg = await worker();
    if (pushOn) {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        send({ type: "pushUnsubscribe", endpoint: sub.endpoint });
        await sub.unsubscribe();
      }
      pushOn = false;
      showToast(t("remote.pushDisabled"));
    } else if ((await Notification.requestPermission()) !== "granted") {
      showToast(t("remote.pushDenied"));
    } else {
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(key) });
      sendSubscription(sub);
      pushOn = true;
      showToast(t("remote.pushEnabled"));
    }
  } catch {
    showToast(errorText("remote.pushUnavailable"), "error");
  } finally {
    pushBusy = false;
    renderBell();
  }
}

/** Safari na iPhone ukáže upozornenia len aplikácii z plochy, ktorá má vlastné úložisko (a teda token). */
function showInstallHint() {
  showSheet(() => ({ title: t("remote.pushInstall"), actions: [{
    icon: "⧉",
    label: t("remote.copyLink"),
    run: () => {
      let token: string | null = null;
      try { token = localStorage.getItem(TOKEN_KEY); } catch { /* súkromný režim */ }
      if (!token) return;
      void navigator.clipboard.writeText(`${location.origin}${location.pathname}#t=${encodeURIComponent(token)}`)
        .then(() => showToast(t("remote.linkCopied")), () => {});
    },
  }] }));
}

if (pushSupported) {
  // Klik na notifikáciu pri otvorenej stránke: service worker povie, ktorú session otvoriť.
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const data: unknown = e.data;
    if (typeof data === "object" && data !== null && (data as { type?: unknown }).type === "open") {
      const id = (data as { id?: unknown }).id;
      if (typeof id === "string") { pendingOpen = id; openPending(); }
    }
  });
}

// Skrytá stránka (zamknutý telefón, iná appka) sessions nesleduje, inak by na desktope stlmila upozornenia.
document.addEventListener("visibilitychange", () => {
  if (!openId) return;
  if (document.hidden) {
    send(mode === "chat" ? { type: "chatClose", id: openId } : { type: "unsubscribe", id: openId });
    pendingSubscribe = false;
  } else {
    attach();
  }
});

const token = loadToken();
if (!token) {
  app.append(pairScreen(t("remote.pairFirst")));
} else {
  paneEl.append(h("p", "pane-empty", t("remote.pick")));
  renderList();
  renderBanner();
  connect(token);
}
