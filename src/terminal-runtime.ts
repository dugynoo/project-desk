import { writeClipboard } from "./clipboard.ts";
import { call } from "./ipc.ts";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebglAddon } from "@xterm/addon-webgl";
import type { MonitoredRuntime } from "./agent-monitor.ts";
import { createSearchBar } from "./terminal-search.ts";
import { $, el } from "./dom.ts";
import { errorText } from "./i18n.ts";
import { terminalTheme } from "./theme.ts";
import { appWheelSteps, copiedText, recordWebglLoss, webglGivenUp, WEBGL_RETRY_DELAYS_MS, isTypedInput, isUuid, monoFontStack, normalizeScrollback, type Session, type PersistedState, type Status } from "./model.ts";

export interface Runtime extends MonitoredRuntime {
  outputId?: string;
  term: Terminal;
  fit: FitAddon;
  webgl?: WebglAddon;
  search: SearchAddon;
  searchBar: HTMLElement;
  pane: HTMLElement;
  host: HTMLElement;
  head: HTMLElement;
  /** Odložená zmena šírky, pozri fitTerminal. */
  colsTimer?: ReturnType<typeof setTimeout>;
  /** Mobil prebral veľkosť PTY; desktop ju vráti pri vlastnej aktivite. */
  remoteSized?: boolean;
  /** Odkaz pod myšou, pre menu na pravom kliku. */
  hoverLink?: { url: string } | { file: string; line?: number } | { dir: string };
}

// Po páde GPU (TDR ovládača, pád GPU procesu WebView) stratia kontext všetky terminály. Atlas
// písma zdieľajú a jeho stránky sú 2D canvasy na GPU, ktoré pád vymaže; terminál, ktorý by si
// ho po obnovení vzal znova, by kreslil prázdne glyfy (xterm.js #6257, opravené až v addon-webgl
// 0.20). WebGL preto pri strate pustia všetky terminály naraz, atlas zmizne z cache a medzitým
// kreslí DOM renderer. Keď sa dá WebGL znova vytvoriť, layout ho vráti viditeľným terminálom.
let webglRuntimes: { values(): Iterable<Runtime> } = new Map();
let relayout = () => {};
let webglLosses: number[] = [];
/** DOM renderer až do reštartu: WebGL nejde alebo GPU padá opakovane. */
let webglOff = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryAttempt = 0;

/** Terminály, ktorým sa pri páde GPU zahodí WebGL, a prekreslenie, ktoré ho vráti. */
export function initWebglRecovery(runtimes: { values(): Iterable<Runtime> }, layout: () => void) {
  webglRuntimes = runtimes;
  relayout = layout;
}

function dropAllWebgl() {
  for (const rt of webglRuntimes.values()) {
    const gl = rt.webgl;
    rt.webgl = undefined;
    gl?.dispose();
  }
}

function webglFailed() {
  dropAllWebgl();
  const now = Date.now();
  webglLosses = recordWebglLoss(webglLosses, now);
  if (webglGivenUp(webglLosses, now)) {
    webglOff = true;
    clearTimeout(retry);
    retry = undefined;
    return;
  }
  if (retry === undefined) scheduleWebglRetry();
}

function scheduleWebglRetry() {
  const delay = WEBGL_RETRY_DELAYS_MS[retryAttempt++];
  if (delay === undefined) { webglOff = true; return; }
  retry = setTimeout(() => {
    // Skryté okno počká; Chromium obnovuje canvasy až po zobrazení.
    if (document.hidden) {
      document.addEventListener("visibilitychange", () => { retry = undefined; scheduleWebglRetry(); }, { once: true });
      retryAttempt--;
      return;
    }
    retry = undefined;
    if (webglAvailable()) {
      retryAttempt = 0;
      relayout();
    } else {
      scheduleWebglRetry();
    }
  }, delay);
}

/** Po opakovanom páde GPU Chromium WebGL na chvíľu zablokuje a `getContext` vráti null. */
function webglAvailable(): boolean {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return false;
  const ok = !gl.isContextLost();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return ok;
}

/**
 * addon-webgl 0.19 pri dispose nezruší interval blikania kurzora (manažér nie je registrovaný,
 * v xterm.js master opravené). Interval by bežal navždy a držal celý zatvorený terminál
 * aj s históriou, preto ho zrušíme pred dispose sami.
 */
function stopCursorBlinkOnDispose(gl: WebglAddon) {
  const internals = gl as unknown as { _renderer?: { _cursorBlinkStateManager?: { clear(): void } } };
  const dispose = gl.dispose.bind(gl);
  gl.dispose = () => {
    internals._renderer?._cursorBlinkStateManager?.clear();
    dispose();
  };
}

export function attachWebgl(rt: Runtime) {
  if (webglOff || retry !== undefined || rt.webgl) return;
  let gl: WebglAddon | undefined;
  const lose = () => {
    if (gl && rt.webgl === gl) webglFailed();
  };
  try {
    gl = new WebglAddon();
    stopCursorBlinkOnDispose(gl);
    gl.onContextLoss(lose);
    const before = new Set(rt.host.querySelectorAll("canvas"));
    rt.term.loadAddon(gl);
    rt.webgl = gl;
    // Addon by na obnovenie kontextu čakal 3 s s prázdnym canvasom; pustíme ho hneď.
    for (const canvas of rt.host.querySelectorAll("canvas")) {
      if (!before.has(canvas)) canvas.addEventListener("webglcontextlost", lose, { once: true });
    }
  } catch {
    rt.webgl = undefined;
    gl?.dispose();
    webglFailed();
  }
}

/** Desktop si vezme veľkosť PTY späť od mobilu (rozmery sú tie z desktopového xtermu). */
export function reclaimSize(rt: Runtime, id: string) {
  if (!rt.remoteSized) return;
  rt.remoteSized = false;
  if (rt.running) void call("pty_resize", { id, cols: rt.term.cols, rows: rt.term.rows }).catch(() => {});
}

/**
 * Ako terminál vo VS Code: pri dlhej histórii mení výšku hneď, ale šírku až po
 * 100 ms pokoja. Prepočet zalomenia je drahý a agent pri každej zmene šírky prekresľuje,
 * takže ťahanie okna mu nepošle desiatky zmien za sebou.
 */
export function fitTerminal(rt: Runtime) {
  const dims = rt.fit.proposeDimensions();
  if (!dims || isNaN(dims.cols) || isNaN(dims.rows)) return;
  const { term } = rt;
  clearTimeout(rt.colsTimer);
  rt.colsTimer = undefined;
  if (term.buffer.normal.length < 200) {
    if (dims.cols !== term.cols || dims.rows !== term.rows) term.resize(dims.cols, dims.rows);
    return;
  }
  if (dims.rows !== term.rows) term.resize(term.cols, dims.rows);
  if (dims.cols === term.cols) return;
  rt.colsTimer = setTimeout(() => {
    rt.colsTimer = undefined;
    const latest = rt.fit.proposeDimensions();
    if (latest && !isNaN(latest.cols) && !isNaN(latest.rows) && (latest.cols !== term.cols || latest.rows !== term.rows)) term.resize(latest.cols, latest.rows);
  }, 100);
}

interface Dependencies {
  toast: (message: string) => void;
  getState: () => PersistedState;
  /** macOS: kopírovanie a vkladanie je na Cmd, Ctrl ostáva terminálu. */
  isMac: () => boolean;
  runtimes: Map<string, Runtime>;
  setupLinks: (rt: Runtime, session: Session) => void;
  isAppShortcut: (event: KeyboardEvent) => boolean;
  handleGlobalKey: (event: KeyboardEvent) => boolean;
  isWatched: (id: string) => boolean;
  unread: Set<string>;
  renderSidebar: () => void;
  notify: (id: string, status: Status) => Promise<void>;
  select: (id: string, focus?: boolean) => void;
  /** Text the user typed or pasted (not terminal replies such as focus reports). */
  onTyped?: (id: string) => void;
  /** Every chunk of input written to the session's process (keys, pastes and terminal replies), before it is written. */
  onInput?: (id: string, data: string) => void;
}

/** Owns xterm construction and input events; process lifetime is managed separately. */
export function createTerminalFactory({ toast, getState, isMac, runtimes, setupLinks, isAppShortcut, handleGlobalKey,
  isWatched, unread, renderSidebar, notify, select, onTyped, onInput }: Dependencies) {
  return function createRuntime(s: Session): Runtime {
    const pane = el("div", "pane");
    const head = el("div", "pane-head");
    const host = el("div", "term");
    pane.append(head, host);
    $("#stage").append(pane);

    const term = new Terminal({
      fontFamily: monoFontStack(isMac()),
      fontSize: getState().settings.fontSize,
      // Bliká len aktívny terminál (`layout`), skryté nebudia procesor.
      cursorBlink: false,
      scrollback: normalizeScrollback(getState().settings.terminalScrollback),
      allowProposedApi: true,
      theme: terminalTheme(getState().settings.theme),
      macOptionIsMeta: getState().settings.optionAsMeta,
      // Codex TUI a vim zachytávajú myš; Option+ťahanie potom aj tak označí text.
      macOptionClickForcesSelection: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    // Agents measure emoji such as ✅ and ✍️ (base + VS16) as two cells; Unicode 6/11 widths
    // ignore the variation selector and shift their table borders. The addon activates "15-graphemes".
    term.loadAddon(new UnicodeGraphemesAddon());
    term.open(host);

    const searchBar = createSearchBar(term, search, isAppShortcut);
    pane.append(searchBar);
    const rt: Runtime = { term, fit, search, searchBar, pane, host, head, running: false, closing: false };
    setupLinks(rt, s);

    let lastInputError = -Infinity;
    const writeInput = (data: string) => {
      if (!rt.running) return;
      void call("pty_write", { id: s.id, data }).catch((error: unknown) => {
        if (!rt.running || rt.closing) return;
        // Holding a key against a stalled process must not flood the UI.
        const now = performance.now();
        if (now - lastInputError >= 3000) {
          lastInputError = now;
          toast(errorText(error));
        }
      });
    };
    /** Input from the terminal: reported, then written. */
    const input = (data: string) => {
      onInput?.(s.id, data);
      writeInput(data);
    };

    // In the alternate screen or with mouse tracking (Codex TUI, vim), xterm.js 6 turns each wheel event
    // into a single arrow key or wheel report, so one mouse notch moves just one line. Replay the event
    // so the app receives a native terminal's three steps per notch.
    const replayedWheel = new WeakSet<WheelEvent>();
    term.attachCustomWheelEventHandler((e) => {
      if (replayedWheel.has(e) || e.shiftKey) return true;
      if (term.buffer.active.type !== "alternate" && term.modes.mouseTrackingMode === "none") return true;
      const target = e.target instanceof Element ? e.target : host;
      for (let i = 1; i < appWheelSteps(e.deltaY, e.deltaMode); i++) {
        const copy = new WheelEvent("wheel", {
          deltaY: e.deltaY, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY,
          ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, bubbles: true, cancelable: true,
        });
        replayedWheel.add(copy);
        target.dispatchEvent(copy);
      }
      return true;
    });

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      reclaimSize(rt, s.id);
      // Na macu ide Ctrl do terminálu (Ctrl+C preruší, Ctrl+V vloží obrázok v Claude Code).
      const mod = isMac() ? e.metaKey : e.ctrlKey;
      if (isAppShortcut(e) && $("#overlay").hidden) return handleGlobalKey(e);
      // Ctrl+C kopíruje, keď je niečo označené; inak ide do procesu ako prerušenie.
      if (mod && e.key.toLowerCase() === "c" && term.hasSelection()) {
        // Zalomenie od agenta sa od dvoch riadkov kódu odlíšiť nedá, preto riadky spája len Ctrl+Shift+C.
        // V shelli môžu byť riadky zarovnané zámerne (stĺpce, tabuľky).
        const columns = e.shiftKey && s.provider !== "shell" ? term.cols : undefined;
        void writeClipboard(copiedText(term.getSelection(), term.getSelectionPosition()?.start.x, columns));
        term.clearSelection();
        e.preventDefault();
        return false;
      }
      // Ctrl+V nechá prehliadač vyvolať paste, ktorý xterm spracuje (vrátane bracketed paste).
      if (mod && e.key.toLowerCase() === "v") return false;
      // Shift+Enter = nový riadok v Claude Code (rovnako ako Alt+Enter).
      if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.metaKey) {
        input("\x1b\r");
        e.preventDefault();
        return false;
      }
      return true;
    });

    term.onData((data) => {
      if (isTypedInput(data)) onTyped?.(s.id);
      input(data);
    });
    // Zmena rozmerov na desktope (aj z fitTerminal) posiela veľkosť sama, takže vráti aj nárok od mobilu.
    term.onResize(({ cols, rows }) => {
      rt.remoteSized = false;
      if (rt.running) void call("pty_resize", { id: s.id, cols, rows }).catch(() => {});
    });
    term.onBell(() => {
      // Claude a Codex so známou konverzáciou hlásia stav inak; zvonček by notifikáciu zdvojil.
      const tracked = (s.provider === "claude" || s.provider === "antigravity") || (s.provider === "codex" && isUuid(s.agentSessionId));
      // Kým relácia nie je prečítaná, ďalšie zvončeky nič nepridajú (cat binárky ich pošle stovky).
      if (!tracked && !isWatched(s.id) && !unread.has(s.id)) {
        unread.add(s.id);
        renderSidebar();
        void notify(s.id, "needs-you");
      }
    });
    term.textarea?.addEventListener("focus", () => {
      reclaimSize(rt, s.id);
      if (getState().ui.activeSessionId !== s.id) select(s.id, false);
    });
    head.addEventListener("click", event => {
      if (!(event.target instanceof Element && event.target.closest("button"))) select(s.id);
    });

    runtimes.set(s.id, rt);
    return rt;
  };
}
