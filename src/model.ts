// Čistá doménová logika bez DOM a Tauri, aby sa dala testovať v Node.
import type { PushSubscriptionKeys, VapidKeys } from "./web-push.ts";

export type Provider = "claude" | "codex" | "antigravity" | "shell";
export const PROVIDERS: Provider[] = ["claude", "codex", "antigravity", "shell"];
export const PROVIDER_LABEL: Record<Provider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", shell: "Shell" };

/** Import stays stopped until explicitly launched. Linking never restarts a process. */
export function importConversation(state: PersistedState, projectId: string, provider: Provider, agentId: string,
  title: string, id: string, now: number, targetId?: string): Session | "invalid" | "duplicate" {
  const normalized = agentId.trim().toLowerCase();
  const target = targetId ? state.sessions.find(s => s.id === targetId) : undefined;
  if (provider === "shell" || !isUuid(normalized) || !state.projects.some(p => p.id === projectId)
    || target?.background
    || (targetId && (!target || target.projectId !== projectId || target.provider !== provider))) return "invalid";
  if (state.sessions.some(s => s.id !== targetId && s.provider === provider && s.agentSessionId?.toLowerCase() === normalized)) return "duplicate";
  const s: Session = target ?? { id, projectId, provider, title: title.trim().slice(0, 300) || `${PROVIDER_LABEL[provider]} ${normalized.slice(0, 8)}`,
    createdAt: now, lastUsedAt: now, stopped: true };
  s.agentSessionId = normalized;
  s.started = true;
  s.hasConversation = true;
  if (!target) state.sessions.push(s);
  state.closedSessions = state.closedSessions.filter(old => old.provider !== provider || old.agentSessionId?.toLowerCase() !== normalized);
  return s;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  collapsed?: boolean;
  /** Pripnuté projekty sú vždy hore. */
  pinned?: boolean;
  /** Priečinok je Git worktree vytvorený z appky; pri odstránení projektu ponúkne zmazať aj ten. */
  worktree?: boolean;
  /** Agent profiles of this project (name, role, rules, provider). */
  agentProfiles?: AgentProfile[];
}

export type AgentProvider = "claude" | "codex";

export interface AgentProfile {
  id: string;
  name: string;
  role: string;
  rules: string;
  provider: AgentProvider;
}

/** Text, ktorý sa vloží do terminálu ako prompt. Bez `projectId` platí pre všetky projekty. */
export interface PromptTemplate {
  id: string;
  name: string;
  text: string;
  /** Po vložení hneď odoslať (Enter). */
  send: boolean;
  projectId?: string;
}

export interface Session {
  /** Native worker ownership survives attachment/app exit. Only set for new sessions. */
  background?: boolean;
  id: string;
  projectId: string;
  provider: Provider;
  title: string;
  /** ID konverzácie agenta. Claude: zadáme ho cez `--session-id`, hooky ho môžu zmeniť (napr. po /clear).
   *  Codex: dohľadá sa z jeho session súborov po spustení. */
  agentSessionId?: string;
  /** Kedy sa naposledy spustil terminál (pre dohľadanie Codex konverzácie). */
  lastStartAt?: number;
  /** Claude už dostal aspoň jeden prompt, takže `--resume` má čo obnoviť. */
  hasConversation?: boolean;
  /** Proces už niekedy bežal (pre Codex: ponúknuť `codex resume` namiesto nového štartu). */
  started?: boolean;
  stopped?: boolean;
  /** Windows ended the process during shutdown; eligible for configured auto-resume. */
  resumeAfterShutdown?: boolean;
  /** The agent was working when the app closed; cleared once it works again. */
  interrupted?: boolean;
  /** Skrytá v sidebare; proces beží ďalej a vráti sa, keď na teba čaká. */
  hidden?: boolean;
  /** Používateľ ju ručne označil ako neprečítanú; zruší sa pri otvorení. */
  markedUnread?: boolean;
  /** Profile (of the session's own project) this session runs as. */
  agentProfileId?: string;
  exitCode?: number | null;
  createdAt: number;
  lastUsedAt: number;
}

export interface Settings {
  claudeBackground: boolean;
  showGitBranch: boolean;
  /** Voliteľné Git funkcie: prehľad zmien projektu, zmeny za ťah agenta, relácie vo worktree. */
  changesPanel: boolean;
  turnChanges: boolean;
  worktrees: boolean;
  fontSize: number;
  shortcuts: Partial<Record<ActionId, string>>;
  defaultProvider: Provider;
  claudeCommand: string;
  antigravityCommand: string;
  codexCommand: string;
  codexResumeCommand: string;
  shell: string;
  /** Jazyk UI: "en" | "sk" | "cs". */
  language: string;
  /** ID nájdeného editora, "" = prvý nájdený, "custom" = vlastný program. */
  fileEditor: "builtin" | "external";
  /** Ako vstavaný editor otvorí Markdown z odkazu v termináli. */
  markdownOpen: "preview" | "edit";
  editorFontSize: number;
  editorWordWrap: boolean;
  /** Farebná téma (`theme.ts`). */
  theme: string;
  /** Koľko riadkov histórie drží terminál (0 = žiadnu). */
  terminalScrollback: number;
  /** macOS: Option posiela Meta (Esc+kláves) namiesto znakov ako ∫ alebo diakritiky. */
  optionAsMeta: boolean;
  editorId: string;
  customEditorPath: string;
  /** Argumenty vlastného editora; `%TARGET_PATH%` = súbor alebo priečinok, `%LINE%` = riadok. */
  customEditorArgs: string;
  notifications: boolean;
  /** Po spustení aplikácie hneď obnoviť všetky relácie (Claude/Codex pokračujú v tej istej konverzácii). */
  autoResume: boolean;
  /** Po aktualizácii Claude Code/Codexu reštartovať nečinné relácie, aby bežali na novej verzii. */
  restartOnAgentUpdate: boolean;
  /** Prípony, ktoré Ctrl+klik otvorí v predvolenej aplikácii systému namiesto editora. */
  systemOpenExts: string;
  /** Vzdialený prístup z mobilu (loopback server + `tailscale serve`). */
  remoteAccess: boolean;
  remotePort: number;
  /** Ručne zadaná adresa v tailnete; "" = zistiť z Tailscale. */
  remoteAddress: string;
}

/** Nainštalovaný editor z backendu (`list_editors`). */
export interface EditorInfo {
  id: string;
  label: string;
  path: string;
}

export const CUSTOM_EDITOR = "custom";

/** ID editorov z backendu; starý `editorCommand` (napr. "cursor") sa na ne mapuje 1:1. */
const KNOWN_EDITORS = new Set(
  "cursor code code-insiders windsurf codium trae zed subl idea webstorm phpstorm pycharm rider goland rustrover clion notepad++".split(" "),
);

/** Starý príkaz editora → ID. Neznámy príkaz (vlastný) → "" = prvý nájdený editor. */
export function migrateEditorCommand(command: string): string {
  const c = command.trim().toLowerCase();
  return KNOWN_EDITORS.has(c) ? c : "";
}

/** Verzia predvolených nastavení; pri zvýšení sa staré predvolené hodnoty nahradia novými. */
export const SETTINGS_REV = 3;

export interface PersistedState {
  savedLayouts: SavedLayout[];
  notifications: AttentionEvent[];
  version: 1;
  projects: Project[];
  sessions: Session[];
  templates: PromptTemplate[];
  closedSessions: Session[];
  settings: Settings;
  settingsRev: number;
  /** Notifikácie na spárované mobily: kľúč desktopu a odbery ich prehliadačov. */
  push?: PushState;
  ui: { sidebarWidth: number; sidebarAutoHide?: boolean; grid: boolean; paneLayout: PaneLayout; paneSlots: (string | null)[]; paneSizes: Record<string, number[]>; pinnedSessionIds: string[]; activeSessionId?: string };
}

export const DEFAULT_SETTINGS: Settings = {
  claudeBackground: false,
  showGitBranch: false,
  changesPanel: false,
  turnChanges: false,
  worktrees: false,
  fontSize: 13,
  shortcuts: {},
  defaultProvider: "claude",
  claudeCommand: "claude --dangerously-skip-permissions",
  // Without the shared Codex daemon the conversation belongs to this terminal's process tree,
  // so restarting Project Desk does not leave it "open in another app".
  codexCommand: "codex --dangerously-bypass-approvals-and-sandbox --no-daemon",
  codexResumeCommand: "codex resume --dangerously-bypass-approvals-and-sandbox --no-daemon",
  antigravityCommand: "agy",
  shell: "",
  language: "en",
  fileEditor: "builtin",
  markdownOpen: "preview",
  editorFontSize: 13,
  editorWordWrap: false,
  theme: "dark",
  terminalScrollback: 5000,
  optionAsMeta: false,
  editorId: "",
  customEditorPath: "",
  customEditorArgs: "%TARGET_PATH%",
  notifications: true,
  autoResume: true,
  restartOnAgentUpdate: true,
  systemOpenExts: "html htm pdf png jpg jpeg gif webp svg",
  remoteAccess: false,
  remotePort: 47615,
  remoteAddress: "",
};

/** Predvolené hodnoty z rev 1; ak ich používateľ nezmenil, prejdú na nové. */
const REV1_DEFAULTS: Partial<Settings> = { codexCommand: "codex", codexResumeCommand: "codex resume" };
const REV2_DEFAULTS: Partial<Settings> = {
  codexCommand: "codex --dangerously-bypass-approvals-and-sandbox",
  codexResumeCommand: "codex resume --dangerously-bypass-approvals-and-sandbox",
};

export function emptyState(): PersistedState {
  return {
    savedLayouts: [],
    notifications: [],
    version: 1,
    projects: [],
    sessions: [],
    templates: [],
    closedSessions: [],
    settings: { ...DEFAULT_SETTINGS },
    settingsRev: SETTINGS_REV,
    ui: { sidebarWidth: 280, grid: false, paneLayout: "grid", paneSlots: [null, null], paneSizes: {}, pinnedSessionIds: [] },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Načíta uložený stav; poškodené záznamy zahodí namiesto pádu celej aplikácie. */
export function parseState(raw: string | null | undefined): { state: PersistedState; dropped: number } {
  const state = emptyState();
  let dropped = 0;
  if (!raw) return { state, dropped };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { state, dropped: 1 };
  }
  if (!isObj(data)) return { state, dropped: 1 };

  for (const p of Array.isArray(data.projects) ? data.projects : []) {
    if (isObj(p) && str(p.id) && str(p.name) && str(p.path)) {
      const profiles: AgentProfile[] = [];
      for (const raw of Array.isArray(p.agentProfiles) ? p.agentProfiles : []) {
        const profile = parseProfile(raw);
        if (profile && !profiles.some((x) => x.id === profile.id) && !profileNameTaken(profiles, profile.name)) profiles.push(profile);
      }
      state.projects.push({ id: p.id, name: p.name, path: p.path, collapsed: p.collapsed === true, pinned: p.pinned === true,
        ...(p.worktree === true ? { worktree: true } : {}),
        ...(profiles.length ? { agentProfiles: profiles } : {}) });
    } else dropped++;
  }
  const projectIds = new Set(state.projects.map((p) => p.id));
  for (const t of Array.isArray(data.templates) ? data.templates : []) {
    if (isObj(t) && str(t.id) && str(t.name) && typeof t.text === "string" && (t.projectId === undefined || projectIds.has(t.projectId as string))) {
      state.templates.push({
        id: t.id,
        name: t.name,
        text: t.text,
        send: t.send === true,
        projectId: str(t.projectId) ? t.projectId : undefined,
      });
    } else dropped++;
  }
  for (const s of Array.isArray(data.sessions) ? data.sessions : []) {
    if (
      isObj(s) &&
      str(s.id) &&
      str(s.projectId) &&
      projectIds.has(s.projectId) &&
      PROVIDERS.includes(s.provider as Provider) &&
      typeof s.title === "string"
    ) {
      state.sessions.push({
        id: s.id,
        projectId: s.projectId,
        provider: s.provider as Provider,
        title: s.title,
        background: s.provider === "claude" && s.background === true,
        agentSessionId: isUuid(s.agentSessionId) ? s.agentSessionId : undefined,
        hasConversation: s.hasConversation === true,
        started: s.started === true,
        stopped: s.stopped === true,
        resumeAfterShutdown: s.stopped === true && s.resumeAfterShutdown === true,
        interrupted: s.interrupted === true,
        hidden: s.hidden === true,
        markedUnread: s.markedUnread === true || undefined,
        ...(agentProfileIdFits(state, s) ? { agentProfileId: s.agentProfileId as string } : {}),
        exitCode: typeof s.exitCode === "number" && Number.isInteger(s.exitCode) ? s.exitCode : undefined,
        lastStartAt: typeof s.lastStartAt === "number" ? s.lastStartAt : undefined,
        createdAt: num(s.createdAt, Date.now()),
        lastUsedAt: num(s.lastUsedAt, Date.now()),
      });
    } else dropped++;
  }
  if (Array.isArray(data.closedSessions)) {
    const archived = parseState(JSON.stringify({ projects: state.projects, sessions: data.closedSessions }));
    const activeIds = new Set(state.sessions.map((s) => s.id));
    state.closedSessions = archived.state.sessions.filter((s) => !activeIds.has(s.id)).slice(0, 20);
    dropped += archived.dropped;
  }
  const notificationIds = new Set<string>();
  for (const n of Array.isArray(data.notifications) ? data.notifications : []) {
    if (!isObj(n) || !str(n.id) || notificationIds.has(n.id) || !str(n.sessionId)
      || typeof n.sessionTitle !== "string" || typeof n.projectName !== "string"
      || !PROVIDERS.includes(n.provider as Provider) || n.provider === "shell"
      || (n.kind !== "done" && n.kind !== "needs-you")
      || typeof n.at !== "number" || !Number.isFinite(n.at) || n.at < 0 || n.at > 8_640_000_000_000_000) { dropped++; continue; }
    notificationIds.add(n.id);
    state.notifications.push({ id: n.id, sessionId: n.sessionId, sessionTitle: n.sessionTitle.slice(0, 300),
      projectName: n.projectName.slice(0, 300), provider: n.provider as Provider,
      kind: n.kind, at: n.at, read: n.read === true });
  }
  state.notifications.sort((a, b) => b.at - a.at);
  state.notifications = state.notifications.slice(0, ATTENTION_HISTORY_LIMIT);
  const push = data.push;
  if (isObj(push) && isObj(push.vapid) && str(push.vapid.publicKey) && isObj(push.vapid.privateJwk)) {
    const subscriptions = (Array.isArray(push.subscriptions) ? push.subscriptions : []).filter(isPushSubscription).slice(0, MAX_PUSH_SUBSCRIPTIONS)
      .map(s => ({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }));
    state.push = { vapid: { publicKey: push.vapid.publicKey, privateJwk: push.vapid.privateJwk as JsonWebKey }, subscriptions };
  }
  if (isObj(data.settings)) {
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
      if (key === "shortcuts") continue;
      const v = data.settings[key];
      if (typeof v === typeof DEFAULT_SETTINGS[key]) (state.settings as unknown as Record<string, unknown>)[key] = v;
    }
    state.settings.editorFontSize = normalizeFontSize(data.settings.editorFontSize);
    if (!["builtin", "external"].includes(state.settings.fileEditor)) state.settings.fileEditor = "builtin";
    if (!["preview", "edit"].includes(state.settings.markdownOpen)) state.settings.markdownOpen = DEFAULT_SETTINGS.markdownOpen;
    state.settings.fontSize = normalizeFontSize(data.settings.fontSize);
    state.settings.terminalScrollback = normalizeScrollback(data.settings.terminalScrollback);
    state.settings.theme = normalizeTheme(state.settings.theme);
    state.settings.shortcuts = parseShortcuts(data.settings.shortcuts);
    if (!PROVIDERS.includes(state.settings.defaultProvider)) state.settings.defaultProvider = DEFAULT_SETTINGS.defaultProvider;
    if (!["en", "sk", "cs"].includes(state.settings.language)) state.settings.language = DEFAULT_SETTINGS.language;
    const port = state.settings.remotePort;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) state.settings.remotePort = DEFAULT_SETTINGS.remotePort;
    if (typeof data.settings.editorId !== "string" && typeof data.settings.editorCommand === "string") {
      state.settings.editorId = migrateEditorCommand(data.settings.editorCommand);
    }
    const rev = num(data.settingsRev, 1);
    for (const [since, defaults] of [[2, REV1_DEFAULTS], [3, REV2_DEFAULTS]] as const) {
      if (rev >= since) continue;
      for (const [key, old] of Object.entries(defaults) as [keyof Settings, string][]) {
        if (state.settings[key] === old) (state.settings as unknown as Record<string, unknown>)[key] = DEFAULT_SETTINGS[key];
      }
    }
  }
  if (isObj(data.ui)) {
    state.ui.sidebarWidth = clampSidebar(num(data.ui.sidebarWidth, 280));
    state.ui.sidebarAutoHide = data.ui.sidebarAutoHide === true;
    state.ui.grid = data.ui.grid === true;
    if (["grid", "columns", "rows"].includes(data.ui.paneLayout as string)) state.ui.paneLayout = data.ui.paneLayout as PaneLayout;
    if (isObj(data.ui.paneSizes)) {
      for (const [key, value] of Object.entries(data.ui.paneSizes)) {
        if (/^(columns|rows)-[2-8]$|^grid-[xy]$|^grid-x-[34]$/.test(key)) {
          const count = /^grid-[xy]$/.test(key) ? 2 : Number(key.at(-1));
          state.ui.paneSizes[key] = paneWeights(value, count);
        }
      }
    }
    if (Array.isArray(data.ui.pinnedSessionIds)) {
      state.ui.pinnedSessionIds = [...new Set(data.ui.pinnedSessionIds.filter((id): id is string =>
        typeof id === "string" && state.sessions.some((s) => s.id === id)))].slice(0, 4);
    }
    const active = data.ui.activeSessionId;
    if (str(active) && state.sessions.some((s) => s.id === active)) state.ui.activeSessionId = active;
    const legacy = [...new Set([...state.ui.pinnedSessionIds, ...(state.ui.activeSessionId ? [state.ui.activeSessionId] : [])])].slice(0, 4);
    state.ui.paneSlots = normalizePaneSlots(Array.isArray(data.ui.paneSlots) ? data.ui.paneSlots : legacy, new Set(state.sessions.map(s => s.id)));
  }
  const layoutIds = new Set<string>();
  for (const item of Array.isArray(data.savedLayouts) ? data.savedLayouts : []) {
    if (!isObj(item) || !str(item.id) || layoutIds.has(item.id) || !str(item.name)
      || !item.name.trim() || !["grid", "columns", "rows"].includes(item.paneLayout as string)
      || !Array.isArray(item.paneSlots)) { dropped++; continue; }
    layoutIds.add(item.id);
    state.savedLayouts.push({ id: item.id, name: item.name.trim().slice(0, 80),
      paneLayout: item.paneLayout as PaneLayout,
      paneSlots: normalizePaneSlots(item.paneSlots, new Set(state.sessions.map(s => s.id))),
      paneSizes: parsePaneSizes(item.paneSizes),
      ...(str(item.projectId) && state.projects.some(p => p.id === item.projectId) ? { projectId: item.projectId } : {}) });
  }
  return { state, dropped };
}

export interface SavedLayout {
  id: string;
  name: string;
  paneLayout: PaneLayout;
  paneSlots: (string | null)[];
  paneSizes: Record<string, number[]>;
  /** Pohľad projektu: ukáže sa v zozname pod projektom. Bez neho je to spoločné rozloženie. */
  projectId?: string;
}

function parsePaneSizes(value: unknown): Record<string, number[]> {
  const sizes: Record<string, number[]> = {};
  if (isObj(value)) for (const [key, weights] of Object.entries(value)) {
    if (/^(columns|rows)-[2-8]$|^grid-[xy]$|^grid-x-[34]$/.test(key)) {
      sizes[key] = paneWeights(weights, /^grid-[xy]$/.test(key) ? 2 : Number(key.at(-1)));
    }
  }
  return sizes;
}

/** Explicit snapshots: editing the visible panes never changes a saved layout. */
export function savePanePreset(state: PersistedState, id: string, name: string, projectId?: string): boolean {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return false;
  const index = state.savedLayouts.findIndex(item => item.id === id);
  // Prepísanie zachová, ku ktorému projektu pohľad patrí.
  const owner = index < 0 ? projectId : state.savedLayouts[index].projectId;
  const preset: SavedLayout = { id, name: trimmed, paneLayout: state.ui.paneLayout,
    paneSlots: normalizePaneSlots(state.ui.paneSlots, new Set(state.sessions.map(s => s.id))),
    paneSizes: parsePaneSizes(state.ui.paneSizes), ...(owner ? { projectId: owner } : {}) };
  if (index < 0) state.savedLayouts.push(preset); else state.savedLayouts[index] = preset;
  return true;
}

export function applyPanePreset(state: PersistedState, id: string): boolean {
  const preset = state.savedLayouts.find(item => item.id === id);
  if (!preset) return false;
  state.ui.paneLayout = preset.paneLayout;
  state.ui.paneSlots = normalizePaneSlots(preset.paneSlots, new Set(state.sessions.map(s => s.id)));
  state.ui.paneSizes = parsePaneSizes(preset.paneSizes);
  state.ui.grid = true;
  if (!state.ui.activeSessionId || !state.ui.paneSlots.includes(state.ui.activeSessionId)) {
    state.ui.activeSessionId = state.ui.paneSlots.find(id => id !== null) ?? undefined;
  }
  return true;
}

export const clampSidebar = (w: number) => Math.min(640, Math.max(180, Math.round(w)));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

export type Platform = "windows" | "macos" | "linux" | string;

/** Odkaz na env premennú v syntaxe shellu, aby sa cesta nevkladala do príkazu ako text. */
function envRef(platform: Platform, name: string): string {
  return platform === "windows" ? `"$env:${name}"` : `"$${name}"`;
}

/**
 * Príkaz, ktorý shell spustí pri štarte relácie. Do príkazu ide iba text z nastavení,
 * overené UUID a odkaz na env premennú. Názov projektu ani úlohy nikdy.
 */
/** On Windows the Codex hook override keys the project path as a TOML literal string, which cannot hold `'`. */
export function codexHooksFit(platform: Platform, projectPath: string): boolean {
  return platform !== "windows" || !projectPath.includes("'");
}

/** Codex releases before the shared daemon reject `--no-daemon`; they need nothing in its place. */
export function withoutNoDaemon(command: string): string {
  return command.replace(/(^|\s)--no-daemon(?=\s|$)/g, "");
}

/** Pre-approves only Project Desk's own MCP tools for a Claude agent (verified on Claude Code 2.1.337). */
const CLAUDE_ALLOW = "--allowedTools mcp__project-desk";

/** Whether a session can get the messaging tools: needs hooks, not background, and for Codex a usable MCP override. */
export function agentToolsPossible(
  s: Pick<Session, "provider" | "background">,
  o: { hooks: boolean; codexAgentTools: boolean },
): boolean {
  return !s.background && o.hooks && (s.provider === "claude" || (s.provider === "codex" && o.codexAgentTools));
}

export function agentCommand(
  s: Session,
  settings: Settings,
  platform: Platform,
  hooksEnabled: boolean,
  messaging = false,
): string | undefined {
  if (s.provider === "shell") return undefined;
  if (s.provider === "antigravity") {
    const base = settings.antigravityCommand.trim() || "agy";
    return isUuid(s.agentSessionId) ? `${base} --conversation ${s.agentSessionId}` : base;
  }
  if (s.provider === "codex") {
    // SessionStart hook len pre toto spustenie (`-c`), aby Desk poznal ID aj po /resume.
    // Windows override uses TOML literal strings to survive legacy PowerShell argument passing.
    const hooks = hooksEnabled ? ` -c ${envRef(platform, "PROJECT_DESK_CODEX_HOOKS")}` : "";
    // Desk's MCP server (messaging tools) for this launch only; Codex pre-approval lives in the override itself.
    const mcp = hooksEnabled && messaging ? ` -c ${envRef(platform, "PROJECT_DESK_CODEX_MCP")}` : "";
    if (!s.started) return (settings.codexCommand.trim() || "codex") + hooks + mcp;
    const resume = (settings.codexResumeCommand.trim() || "codex resume") + hooks + mcp;
    // So známym ID sa otvorí presne tá konverzácia, inak Codex ukáže výber.
    return isUuid(s.agentSessionId) ? `${resume} ${s.agentSessionId}` : resume;
  }
  const base = settings.claudeCommand.trim() || "claude";
  const parts = [base];
  const id = s.agentSessionId;
  if (isUuid(id)) parts.push(s.hasConversation ? `--resume ${id}` : `--session-id ${id}`);
  if (hooksEnabled) parts.push(`--settings ${envRef(platform, "PROJECT_DESK_HOOK_SETTINGS")}`);
  // `--mcp-config` takes a variable number of values, so it stays last; the allow-list precedes it.
  if (hooksEnabled && messaging && !s.background) parts.push(`${CLAUDE_ALLOW} --mcp-config ${envRef(platform, "PROJECT_DESK_MCP_CONFIG")}`);
  return parts.join(" ");
}

/** Zjednodušený stav pre mobil: bez konverzačných dát. */
export interface PushState {
  vapid: VapidKeys;
  subscriptions: PushSubscriptionKeys[];
}

/** Viac mobilov (a prehliadačov) naraz; najstarší odber vypadne. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

export function isPushSubscription(v: unknown): v is PushSubscriptionKeys {
  return isObj(v) && str(v.endpoint) && v.endpoint.startsWith("https://") && str(v.p256dh) && str(v.auth);
}

/** Pridá alebo obnoví odber (podľa `endpoint`) na koniec zoznamu. */
export function upsertPushSubscription(list: PushSubscriptionKeys[], sub: PushSubscriptionKeys): PushSubscriptionKeys[] {
  return [...list.filter(s => s.endpoint !== sub.endpoint), sub].slice(-MAX_PUSH_SUBSCRIPTIONS);
}

export interface RemoteSnapshot {
  language: string;
  /** Verejný VAPID kľúč desktopu pre odber notifikácií na mobile. */
  pushKey?: string;
  projects: { id: string; name: string }[];
  /**
   * `canPause`: mobil môže agenta pozastaviť (ako ⏸ na desktope); zastavenú session môže spustiť znova.
   * `chat`: konverzácia sa dá čítať ako chat (zdroj pozná len server, pozri `remoteChatSources`).
   * `hidden`: skrytá v sidebare; mobil ju ukáže až po rozbalení „Skryté: N“.
   */
  sessions: { id: string; projectId: string; title: string; provider: Provider; status: Status; running: boolean; canPause: boolean; chat: boolean; hidden: boolean }[];
  /** Nedávno zatvorené sessions (história), ktoré mobil vie obnoviť. */
  closed: { id: string; projectId: string; title: string; provider: Provider }[];
}

export type ChatProvider = "claude" | "codex";

/** Odkiaľ server číta chat; ostáva na serveri, mobil dostane len `chat: true`. */
export function remoteChatSources(state: PersistedState): Record<string, { provider: ChatProvider; agentId: string }> {
  const out: Record<string, { provider: ChatProvider; agentId: string }> = {};
  for (const s of state.sessions) {
    if ((s.provider !== "claude" && s.provider !== "codex") || !isUuid(s.agentSessionId)) continue;
    out[s.id] = { provider: s.provider, agentId: s.agentSessionId };
  }
  return out;
}

/** Projekty v poradí ako v sidebare (pripnuté hore); skryté sessions s príznakom `hidden`. */
export function remoteSnapshot(
  state: PersistedState,
  statusOf: (id: string) => Status,
  running: (id: string) => boolean,
  canPause: (id: string) => boolean,
): RemoteSnapshot {
  const projects = orderedProjects(state.projects);
  const order = new Map(projects.map((p, i) => [p.id, i]));
  // Pole po poli, nikdy spread Session: konverzačné dáta nesmú odísť.
  const sessions = state.sessions
    .filter((s) => order.has(s.projectId))
    .sort((a, b) => order.get(a.projectId)! - order.get(b.projectId)!)
    .map((s) => ({ id: s.id, projectId: s.projectId, title: s.title, provider: s.provider, status: statusOf(s.id), running: running(s.id), canPause: canPause(s.id),
      chat: (s.provider === "claude" || s.provider === "codex") && isUuid(s.agentSessionId), hidden: s.hidden === true }));
  const closed = state.closedSessions
    .filter((s) => order.has(s.projectId))
    .map((s) => ({ id: s.id, projectId: s.projectId, title: s.title, provider: s.provider }));
  return { language: state.settings.language, projects: projects.map((p) => ({ id: p.id, name: p.name })), sessions, closed };
}

/** Nový názov session (z mobilu); prázdny názov nič nezmení. true = zmenilo sa. */
export function renameSession(state: PersistedState, id: string, title: string): boolean {
  const s = state.sessions.find((x) => x.id === id);
  const next = title.trim().slice(0, 300);
  if (!s || !next || next === s.title) return false;
  s.title = next;
  return true;
}

/** Presun z mobilu podľa pravidiel sidebaru (`moveProject` / `moveSession`). true = poradie sa zmenilo. */
export function remoteMove(state: PersistedState, kind: "project" | "session", id: string, to: string, after: boolean): boolean {
  if (kind === "project") {
    const next = moveProject(state.projects, id, to, after);
    if (next === state.projects) return false;
    state.projects = next;
    return true;
  }
  const next = moveSession(state.sessions, id, to, after);
  if (next === state.sessions) return false;
  state.sessions = next;
  return true;
}

/** Skryť / zobraziť session (z mobilu); true = zmenilo sa. */
export function setSessionHidden(state: PersistedState, id: string, hidden: boolean): boolean {
  const s = state.sessions.find((x) => x.id === id);
  if (!s || (s.hidden === true) === hidden) return false;
  s.hidden = hidden;
  return true;
}

export const ROLE_MAX = 200;

/** A profile role is one line of the user's words; empty means none. */
export function normalizeRole(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const role = value.replace(/\s+/g, " ").trim().slice(0, ROLE_MAX).trim();
  return role || undefined;
}

export const PROFILE_NAME_MAX = 60;
export const RULES_MAX = 4000;

export function normalizeProfileName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\s+/g, " ").trim().slice(0, PROFILE_NAME_MAX).trim();
  return name || undefined;
}

export function normalizeRules(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n/g, "\n").trim().slice(0, RULES_MAX).trim() : "";
}

export function parseProfile(raw: unknown): AgentProfile | undefined {
  if (!isObj(raw) || !isUuid(raw.id) || (raw.provider !== "claude" && raw.provider !== "codex")) return undefined;
  const name = normalizeProfileName(raw.name);
  const role = normalizeRole(raw.role);
  if (!name || !role) return undefined;
  return { id: raw.id, name, role, rules: normalizeRules(raw.rules), provider: raw.provider };
}

export function profileNameTaken(profiles: readonly AgentProfile[], name: string, exceptId?: string): boolean {
  const key = name.toLowerCase();
  return profiles.some((p) => p.id !== exceptId && p.name.toLowerCase() === key);
}

/** `base`, else `base 2`, `base 3`...; the base is trimmed so the result fits `max`. */
export function numberedName(taken: (name: string) => boolean, base: string, max = PROFILE_NAME_MAX): string {
  if (base.length <= max && !taken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const name = base.slice(0, Math.max(0, max - suffix.length)).trimEnd() + suffix;
    if (!taken(name)) return name;
  }
}

function agentProfileIdFits(state: PersistedState, s: Record<string, unknown>): boolean {
  if (!isUuid(s.agentProfileId) || s.background === true || (s.provider !== "claude" && s.provider !== "codex")) return false;
  const id = s.agentProfileId;
  return !!state.projects.find((p) => p.id === s.projectId)?.agentProfiles?.some((x) => x.id === id);
}

/** The profile a session runs as: from its own project, only for non-background claude/codex. */
export function agentProfile(state: PersistedState, s: Session): AgentProfile | undefined {
  if ((s.provider !== "claude" && s.provider !== "codex") || s.background || !s.agentProfileId) return undefined;
  return state.projects.find((p) => p.id === s.projectId)?.agentProfiles?.find((x) => x.id === s.agentProfileId);
}

/** How many sessions of the project run as the profile (the library's "agents: n"). */
export function profileUsage(state: PersistedState, projectId: string, profileId: string): number {
  return state.sessions.filter((s) => s.projectId === projectId && agentProfile(state, s)?.id === profileId).length;
}

export function copyProfile(source: AgentProfile, into: readonly AgentProfile[], id: string): AgentProfile {
  return { ...source, id, name: numberedName((n) => profileNameTaken(into, n), source.name) };
}

/** Removes the profile; sessions that used it become plain sessions. Returns how many. */
export function deleteProfile(state: PersistedState, projectId: string, profileId: string): number {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project?.agentProfiles) return 0;
  project.agentProfiles = project.agentProfiles.filter((p) => p.id !== profileId);
  if (!project.agentProfiles.length) delete project.agentProfiles;
  let cleared = 0;
  for (const s of state.sessions) {
    if (s.projectId === projectId && s.agentProfileId === profileId) { delete s.agentProfileId; cleared++; }
  }
  return cleared;
}

export function agentToolsState(o: { agent: boolean; running: boolean; tools: boolean; possible: boolean }): "restart" | "unavailable" | undefined {
  if (!o.agent) return undefined;
  if (!o.possible) return "unavailable";
  return o.running && !o.tools ? "restart" : undefined;
}

export type Status =
  | "exited"
  | "sleeping"
  | "starting"
  | "untracked"
  | "running"
  | "idle"
  | "working"
  | "needs-you"
  | "done"
  /** Claude skončil ťah, ale čaká na vlastné úlohy na pozadí; ozve sa sám. */
  | "background-task"
  | "agent-exited";

/** Typed or pasted text, as opposed to keys and terminal replies (escape sequences, Enter, Ctrl keys). */
export function isTypedInput(data: string): boolean {
  if (data.startsWith("\x1b[200~")) return true;
  return !data.startsWith("\x1b") && /[^\x00-\x1f\x7f]/.test(data);
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * One key the user pressed, or one report the terminal sent, as it affects a half-written prompt:
 * `add` characters, `delete` one (Backspace), `enter`, `interrupt` (Ctrl+C), `edit` with an unknown
 * effect (cursor moves, word deletes, other Ctrl keys), a `key` with none (Esc, Page Up, F keys)
 * and a `reply` (focus, mouse and other terminal reports: no key at all).
 */
type InputKey = { kind: "add"; n: number } | { kind: "delete" | "enter" | "interrupt" | "edit" | "key" | "reply" };

/** Arrows, Home and End (CSI or SS3, with or without modifiers) and Delete: they move the cursor or delete after it. */
function editsAroundCursor(final: string, params: string): boolean {
  if ("ABCDHF".includes(final)) return true;
  return final === "~" && ["1", "3", "4", "7", "8"].includes(params.split(";")[0]);
}

/**
 * A CSI sequence only the terminal sends: private parameters (`<` SGR mouse, `?` and `>` device
 * attributes and modes), intermediates (`$y` mode reports), focus reports, the X10 mouse report,
 * cursor position (`R`), status (`n`) and window (`t`) reports.
 */
function csiReply(params: string, intermediates: string, final: string): boolean {
  if (/^[<=>?]/.test(params) || intermediates) return true;
  if (params === "" && "IOM".includes(final)) return true;
  return "Rnt".includes(final);
}

/** The escape sequence at `i` (data[i] is Esc): where it ends and what it is. */
function escapeSequence(data: string, i: number): { end: number; key: InputKey } {
  const next = data[i + 1];
  // A lone Esc.
  if (next === undefined) return { end: i + 1, key: { kind: "key" } };
  // Shift+Enter and Alt+Enter: a newline in the prompt.
  if (next === "\r" || next === "\n") return { end: i + 2, key: { kind: "add", n: 1 } };
  // Alt+Backspace deletes a word.
  if (next === "\x7f" || next === "\b") return { end: i + 2, key: { kind: "edit" } };
  const rest = data.slice(i);
  const altKey = { end: i + 1 + String.fromCodePoint(data.codePointAt(i + 1)!).length, key: { kind: "edit" } as InputKey };
  if (next === "[") {
    const csi = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(rest);
    // Alt+[ alone.
    if (!csi) return altKey;
    const [all, params, intermediates, final] = csi;
    // An X10 mouse report carries three raw bytes after `\x1b[M`.
    const extra = final === "M" && params === "" ? 3 : 0;
    const kind = csiReply(params, intermediates, final) ? "reply" : editsAroundCursor(final, params) ? "edit" : "key";
    return { end: Math.min(data.length, i + all.length + extra), key: { kind } };
  }
  if (next === "O") {
    const ss3 = /^\x1bO([0-9;]*)([@-~])/.exec(rest);
    if (!ss3) return altKey;
    return { end: i + ss3[0].length, key: { kind: editsAroundCursor(ss3[2], "") ? "edit" : "key" } };
  }
  // Terminal replies in OSC, DCS, APC, PM and SOS strings run up to BEL or ST.
  if ("]P_^X".includes(next)) {
    const bel = data.indexOf("\x07", i + 2);
    const st = data.indexOf("\x1b\\", i + 2);
    if (st >= 0 && (bel < 0 || st < bel)) return { end: st + 2, key: { kind: "reply" } };
    if (bel >= 0) return { end: bel + 1, key: { kind: "reply" } };
    return altKey;
  }
  // Esc and then a control key: the Esc alone, the key is read next.
  if (next < " ") return { end: i + 1, key: { kind: "key" } };
  // Alt+key: Alt+B and Alt+F move the cursor by a word, Alt+D deletes one.
  return altKey;
}

/** The keys and terminal reports in one chunk of terminal input (a chunk can hold several). */
function* inputKeys(data: string): Generator<InputKey> {
  let i = 0;
  while (i < data.length) {
    const c = data[i];
    if (data.startsWith(PASTE_START, i)) {
      const end = data.indexOf(PASTE_END, i + PASTE_START.length);
      const pasted = data.slice(i + PASTE_START.length, end < 0 ? data.length : end);
      yield { kind: "add", n: Math.max(1, [...pasted].length) };
      i = end < 0 ? data.length : end + PASTE_END.length;
      continue;
    }
    if (c === "\x1b") {
      const sequence = escapeSequence(data, i);
      yield sequence.key;
      i = sequence.end;
      continue;
    }
    i++;
    if (c === "\r") yield { kind: "enter" };
    else if (c === "\x03") yield { kind: "interrupt" };
    else if (c === "\x7f" || c === "\b") yield { kind: "delete" };
    else if (c === "\n") yield { kind: "add", n: 1 };
    else if (c < " ") yield { kind: "edit" };
    else {
      // The rest of a surrogate pair.
      if (c >= "\ud800" && c <= "\udbff" && data[i] >= "\udc00" && data[i] <= "\udfff") i++;
      yield { kind: "add", n: 1 };
    }
  }
}

/**
 * Approximate length of the user's half-written prompt after one chunk of terminal input, read key
 * by key. `Infinity`: unknown, and Backspace may then delete nothing. That happens after a cursor
 * move, a key that deletes or edits an unknown amount, and Enter on a draft: Enter does not always
 * send the prompt (backslash Enter is a newline in Claude Code, Enter can accept a completion), and
 * a prompt that is sent starts a turn, which clears the draft. Such keys on an empty prompt start
 * no draft. Terminal reports (focus, mouse, replies) and Esc change nothing.
 * `mode`: what the agent is doing. `idle`: Ctrl+C clears the input. `turn`: Ctrl+C only interrupts
 * the turn and the text stays. `dialog` (it asks the user, or runs a tool the user approved): the
 * input may be the dialog's or the prompt's, so Backspace and Ctrl+C never lower or clear the draft;
 * Enter on a draft makes it unknown as elsewhere (it may accept a completion that lengthens it).
 */
export function draftAfterInput(length: number, data: string, mode: "idle" | "turn" | "dialog" = "idle"): number {
  let n = length;
  for (const key of inputKeys(data)) {
    if (key.kind === "add") n += key.n;
    else if (key.kind === "edit" || key.kind === "enter") { if (n > 0) n = Infinity; }
    else if (mode === "dialog") continue;
    else if (key.kind === "delete") n = Math.max(0, n - 1);
    else if (key.kind === "interrupt") { if (n > 0) n = mode === "turn" ? Infinity : 0; }
  }
  return n;
}

/**
 * The chunk holds a key the user pressed (also Backspace, arrows, Esc, Ctrl keys, Enter, a paste),
 * not only terminal replies (focus, mouse, cursor position, device attributes, OSC/DCS/APC strings).
 */
export function isUserKeyInput(data: string): boolean {
  for (const key of inputKeys(data)) if (key.kind !== "reply") return true;
  return false;
}

/** Reštart na novú verziu agenta nesmie nič stratiť ani prerušiť: len nečinná, práve nesledovaná
 *  relácia bez rozpísaného vstupu, ktorej konverzáciu vie agent obnoviť. Hotovú, ešte neprečítanú
 *  počká, aby nezmizlo „hotovo“. Pracovníkov na pozadí riadi Claude sám. */
export function restartableForUpdate(
  s: Pick<Session, "provider" | "background" | "started" | "agentSessionId" | "markedUnread">,
  status: Status,
  o: { typed: boolean; unread: boolean; watched: boolean },
): boolean {
  if (s.background || (s.provider !== "claude" && s.provider !== "codex")) return false;
  if (o.typed || o.watched) return false;
  if (status === "done") { if (o.unread || s.markedUnread) return false; }
  else if (status !== "idle") return false;
  // Codex bez známeho ID by po `codex resume` ukázal výber konverzácie.
  return s.provider !== "codex" || !s.started || isUuid(s.agentSessionId);
}

/** Agent that exits without undoing its terminal modes leaves mouse and focus reports on, which the
 *  shell behind it then receives as typed text. Written to the terminal emulator only, never to the shell. */
export const AGENT_INPUT_MODES_RESET = ["9", "1000", "1001", "1002", "1003", "1004", "1005", "1006", "1015", "1016"]
  .map(mode => `\x1b[?${mode}l`).join("");
/** `/clear` also sends SessionEnd, immediately followed by SessionStart in the same running agent. */
export const AGENT_EXIT_SETTLE_MS = 1500;

/** Native snapshot is used only on reconnect, never as a periodic status poll. */
export function backgroundStatus(state: string): Status {
  if (state === "working") return "working";
  if (["needs_input", "needs-input", "needsInput"].includes(state)) return "needs-you";
  if (["idle", "completed"].includes(state)) return "done";
  if (["failed", "stopped"].includes(state)) return "agent-exited";
  return "untracked";
}

/** Spawning the shell must not overwrite an agent event received during IPC. */
export function statusAfterSpawn(prev: Status, s: Pick<Session, "provider" | "started" | "agentSessionId">, hooksEnabled: boolean): Status {
  if (prev !== "starting") return prev;
  if (s.provider === "shell") return "running";
  if (s.provider === "codex") return s.started && !isUuid(s.agentSessionId) ? "untracked" : "starting";
  return hooksEnabled ? "starting" : "untracked";
}

/** A missing readiness event is not proof that the agent finished or is working. */
export function statusAfterStartupTimeout(prev: Status): Status {
  return prev === "starting" ? "untracked" : prev;
}

export interface AgentEvent {
  deskSessionId: string;
  agentSessionId?: string | null;
  event: string;
  notificationType?: string | null;
  provider?: "claude" | "antigravity" | "codex";
  toolName?: string | null;
  fullyIdle?: boolean | null;
  /** SessionStart only: startup, resume, clear, compact (Codex also fork). */
  source?: string | null;
}

export interface SessionObservation {
  event: string;
  receivedAt: number;
  snapshot: boolean;
}

/** Snapshot timestamps describe when Desk read the file, not when the event happened. */
export function observeSession(previous: SessionObservation | undefined, event: string, snapshot: boolean, now: number): SessionObservation {
  if (snapshot && previous?.event === event) return previous;
  return { event, snapshot, receivedAt: now };
}

export function sessionDiagnostics(s: Pick<Session, "provider" | "agentSessionId">, running: boolean, hooksEnabled: boolean, observation?: SessionObservation) {
  const linked = isUuid(s.agentSessionId);
  const method = s.provider === "shell" ? "none" : s.provider === "codex" ? "file" : "hooks";
  const reason = !running ? "stopped" : method === "none" ? "shell"
    : method === "hooks" && !hooksEnabled ? "hooksUnavailable"
    : s.provider === "codex" && !linked ? "missingId"
    : observation?.event === "SessionEnd" ? "agentExited"
    : !observation ? (method === "file" ? "awaitingFile" : "awaitingHook") : "receiving";
  const recovery = reason === "stopped" ? "resume"
    : reason === "missingId" || reason === "awaitingFile" ? "link"
    : reason === "awaitingHook" || reason === "agentExited" ? "terminal"
    : reason === "hooksUnavailable" ? "restartApp" : undefined;
  return { linked, method, reason, recovery } as const;
}

// Bez `agent_needs_input`: ten hlási agenta na pozadí, hlavná relácia vtedy nič nerobí.
const NEEDS_INPUT = new Set(["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"]);

/** Nový stav relácie po udalosti z Claude hooku. `undefined` = udalosť stav nemení. */
export function statusAfter(prev: Status, ev: AgentEvent): Status | undefined {
  switch (ev.event) {
    case "SessionStart":
      return "done";
    case "PreInvocation":
    case "UserPromptSubmit":
    case "PostToolUse":
    case "PostToolUseFailure":
      return "working";
    case "PermissionRequest":
    case "StopFailure":
      return "needs-you";
    case "PreToolUse":
      return ev.toolName === "ask_permission" || ev.toolName === "ask_question" ? "needs-you" : "working";
    case "Stop":
      return ev.provider === "antigravity" && ev.fullyIdle === false ? "working" : "done";
    case "SessionEnd":
      return "agent-exited";
    case "Notification":
      if (ev.notificationType && NEEDS_INPUT.has(ev.notificationType)) return "needs-you";
      if (ev.notificationType === "idle_prompt" && ["working", "starting", "untracked", "idle"].includes(prev)) return "done";
      return undefined;
    default:
      return undefined;
  }
}

/** Stavy, pri ktorých má zmysel upozorniť, ak sa používateľ práve nepozerá. */
export const ATTENTION: ReadonlySet<Status> = new Set<Status>(["needs-you", "done"]);

export interface AttentionEvent {
  id: string;
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  provider: Provider;
  kind: "done" | "needs-you";
  at: number;
  read: boolean;
}
export const ATTENTION_HISTORY_LIMIT = 100;

/** Readiness and restored snapshots are not new work completions. */
export function attentionEventKind(previous: Status, next: Status, silent: boolean): AttentionEvent["kind"] | undefined {
  if (silent || previous === next) return;
  if (next === "needs-you") return next;
  if (next === "done" && (previous === "working" || previous === "needs-you")) return next;
  return undefined;
}

export function recordAttention(state: PersistedState, s: Session, kind: AttentionEvent["kind"], id: string, at: number, read: boolean) {
  if (s.provider === "shell") return;
  state.notifications.unshift({ id, sessionId: s.id, sessionTitle: s.title.slice(0, 300),
    projectName: (state.projects.find(p => p.id === s.projectId)?.name ?? "").slice(0, 300),
    provider: s.provider, kind, at, read });
  state.notifications = state.notifications.slice(0, ATTENTION_HISTORY_LIMIT);
}

export function readAttention(state: PersistedState, sessionId?: string): boolean {
  let changed = false;
  for (const n of state.notifications) {
    if (!n.read && (sessionId === undefined || n.sessionId === sessionId)) { n.read = true; changed = true; }
  }
  return changed;
}

/** „Hotovo“ od Claude neplatí, kým bežia jeho úlohy na pozadí (príkazy, agenti). */
export function withBackgroundTasks(status: Status, tasks: number): Status {
  return status === "done" && tasks > 0 ? "background-task" : status;
}

/** Zmena podľa počtu úloh na pozadí zo session súboru. Keď posledná skončí,
 *  Claude dostane správu o dokončení a pokračuje, preto `working`, nie `done`. */
export function statusAfterBackgroundTasks(prev: Status, tasks: number): Status | undefined {
  if (prev === "done" && tasks > 0) return "background-task";
  if (prev === "background-task" && tasks === 0) return "working";
  return undefined;
}

/** Stav podľa udalosti zo session súboru Codexu. */
export function codexStatusAfter(event: string): Status | undefined {
  if (event === "task_started" || event === "turn_started") return "working";
  if (event === "task_complete" || event === "turn_complete") return "done";
  if (event === "turn_aborted") return "done";
  return undefined;
}

/** No event means no evidence; never invent completion from usage metadata. */
/** Esc ends Claude's turn without a Stop hook; its session file records the interrupt instead. */
export function claudeStatusAfterInterrupt(prev: Status, events: readonly string[]): Status | undefined {
  return events.includes("interrupted") && (prev === "working" || prev === "needs-you") ? "done" : undefined;
}

export function codexPollEvents(poll: { events: string[]; status: string | null }): string[] {
  return poll.events.length ? poll.events : poll.status ? [poll.status] : [];
}

/** Poradie v zozname: pripnuté hore, inak tak, ako ich používateľ usporiadal. */
export function orderedProjects(projects: Project[]): Project[] {
  return [...projects.filter((p) => p.pinned), ...projects.filter((p) => !p.pinned)];
}

/** Presunie projekt pred alebo za cieľový. Pri presune medzi pripnuté/nepripnuté prevezme stav cieľa. */
export function moveProject(projects: Project[], fromId: string, toId: string, after: boolean): Project[] {
  const from = projects.find((p) => p.id === fromId);
  const to = projects.find((p) => p.id === toId);
  if (!from || !to || from === to) return projects;
  const rest = projects.filter((p) => p !== from);
  const moved = { ...from, pinned: to.pinned };
  rest.splice(rest.indexOf(to) + (after ? 1 : 0), 0, moved);
  return rest;
}

/** Šablóny pre projekt: najprv jeho vlastné, potom spoločné. */
export function templatesFor(templates: PromptTemplate[], projectId: string | undefined): PromptTemplate[] {
  const byName = (a: PromptTemplate, b: PromptTemplate) => a.name.localeCompare(b.name, "sk");
  return [
    ...templates.filter((t) => t.projectId && t.projectId === projectId).sort(byName),
    ...templates.filter((t) => !t.projectId).sort(byName),
  ];
}

/** Templates whose name or text contains the query (case-insensitive); an empty query keeps all. */
export function searchTemplates(templates: PromptTemplate[], query: string): PromptTemplate[] {
  const q = query.trim().toLowerCase();
  return q ? templates.filter(tpl => `${tpl.name} ${tpl.text}`.toLowerCase().includes(q)) : templates;
}

/** Text pripravený na vloženie do terminálu ako jeden celok (bracketed paste). */
export function pasteSequence(text: string): string {
  // Ukončovacia sekvencia v texte by paste predčasne ukončila a zvyšok by sa vykonal ako príkaz.
  const clean = text.replace(/\x1b\[20[01]~/g, "").replace(/\r?\n/g, "\r");
  return `\x1b[200~${clean}\x1b[201~`;
}

/**
 * Codex (and AGY) on Windows receives a paste as a stream of key presses; an Enter that arrives
 * before it has read them all becomes a newline instead of sending the prompt.
 */
const SLOW_PASTE: ReadonlySet<Provider> = new Set(["codex", "antigravity"]);

/** Delay between pasted text and Enter. Codex on Windows needed more than 150 ms for 122 characters and more than 400 ms for 335. */
export function submitDelayMs(provider: Provider, text: string): number {
  return SLOW_PASTE.has(provider) ? Math.min(500 + text.length, 3000) : 150;
}

/** Whether Desk sees the agent start a turn: Codex by its SessionStart hook or a known session file, AGY by hooks. */
export function turnsObservable(s: Pick<Session, "provider" | "agentSessionId">, hooks: boolean): boolean {
  if (s.provider === "codex") return isUuid(s.agentSessionId) || hooks;
  return s.provider !== "shell" && hooks;
}

/** Further Enters while the agent has not started a turn (Codex had not read 3,370 characters after 4 s). It ignores an Enter on an empty prompt. */
export const SUBMIT_RETRY_DELAYS_MS: readonly number[] = [2500, 5000, 10_000];

const TURN_STATUSES: ReadonlySet<Status> = new Set(["working", "needs-you", "background-task"]);

/**
 * Press Enter again? Only for a slow-paste agent whose turn Desk can observe, while no turn has
 * started and nobody typed in the terminal. A new Codex reports its conversation as the first
 * prompt starts. An agent that was already working only queues the text, so its submit cannot
 * be told apart and Enter is not repeated; it could also confirm a question there.
 * `anyProvider`: any agent, under the same conditions; agent-message notices use it, because a
 * Claude that has just resumed may still be loading its conversation and lose the first Enter.
 */
export function shouldRetrySubmit(
  provider: Provider,
  before: { status: Status; agentSessionId?: string },
  now: { status: Status; agentSessionId?: string },
  o: { typed: boolean; observable: boolean; anyProvider?: boolean },
): boolean {
  if ((!o.anyProvider && !SLOW_PASTE.has(provider)) || o.typed || !o.observable) return false;
  if (TURN_STATUSES.has(before.status) || TURN_STATUSES.has(now.status)) return false;
  return now.agentSessionId === before.agentSessionId;
}

/** Text z terminálu na skopírovanie: bez medzier na konci riadkov a bez spoločného odsadenia.
 * `startColumn` je stĺpec, kde výber začína; prvý riadok sa počíta, akoby mal pred sebou toľko medzier.
 * S `columns` spojí riadky, ktoré agent zalomil len preto, že ďalšie slovo by sa do šírky terminálu nezmestilo.
 */
export function copiedText(text: string, startColumn = 0, columns = Infinity): string {
  const lines = text.split("\n").map(line => line.trimEnd());
  const offset = (i: number) => i === 0 ? startColumn : 0;
  const indents = lines.map((line, i) => line.length - line.trimStart().length + offset(i));
  const indent = Math.min(...lines.flatMap((line, i) => line ? [indents[i]] : []));
  if (!Number.isFinite(indent)) return lines.join("\n");
  const wrapped = (i: number) => {
    const [previous, next] = [lines[i - 1], lines[i].trimStart()];
    if (!previous || !next || LIST_ITEM.test(next) || !/^[\p{L}\p{N}("'„“]/u.test(next)) return false;
    // Pokračovanie odrážky začína pod textom, nie pod značkou.
    const continuation = indents[i - 1] + (previous.trimStart().match(LIST_ITEM)?.[0].length ?? 0);
    const width = [...previous].length + offset(i - 1);
    return indents[i] === continuation && width + 1 + [...next.split(" ")[0]].length > columns - WRAP_SLACK;
  };
  const result: string[] = [];
  lines.forEach((line, i) => {
    const rest = line.slice(Math.max(0, indent - offset(i)));
    if (i > 0 && wrapped(i)) result[result.length - 1] += " " + rest.trimStart();
    else result.push(rest);
  });
  return result.join("\n");
}
const LIST_ITEM = /^(?:[-*+•⏺]|\d+[.)])\s+/;
/** Agenti nechávajú pri pravom okraji pár voľných stĺpcov. */
const WRAP_SLACK = 4;

/** Literal file references for a single paste, never an Enter or a command.
 * Quote for the default shells (PowerShell on Windows, POSIX elsewhere).
 * Reject control characters instead of silently changing a filename.
 */
export function droppedFilePaths(paths: readonly string[], platform: string): string | undefined {
  if (!paths.length || paths.some(path => !path || /[\x00-\x1f\x7f-\x9f]/.test(path))) return;
  return paths.map(path => `'${path.replace(/'/g, platform === "windows" ? "''" : "'\\''")}'`).join(" ") + " ";
}

export interface FileRef {
  /** Index začiatku v riadku (od 0). */
  index: number;
  length: number;
  path: string;
  line?: number;
}

/** Písmená vrátane diakritiky, číslice a podčiarkovník. */
const WORD = String.raw`\p{L}\p{M}\p{N}_`;
const EXT_LINE = String.raw`\.[A-Za-z][A-Za-z0-9]{0,7}(?::(\d+)(?::\d+)?|\((\d+)(?:,\d+)?\))?`;
/** Celý názov súboru začínajúceho bodkou bez ďalšej prípony (`.env`, `.gitignore`). */
const DOTFILE = String.raw`\.[A-Za-z][${WORD}-]*(?![${WORD}]|\.[${WORD}])`;
const FILE_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[${WORD}.@+-]+[\\/])*` +
    String.raw`(?:\.?[${WORD}@+-][${WORD}.@+-]*${EXT_LINE}|${DOTFILE})`,
  "gu",
);
/** Znak cesty pod koreňom projektu vrátane oddeľovačov; jednu medzeru za sebou pripustíme. */
const BACKTICK = "`";
const PATH_CHAR = String.raw`(?:[^\s:*?"<>|'${BACKTICK}()\[\]]| (?! ))`;

function fileRef(m: RegExpMatchArray, index = m.index ?? 0): FileRef {
  const suffix = m[1] ?? m[2];
  const path = suffix ? m[0].slice(0, m[0].search(/[:(]\d+[\d:,)]*$/)) : m[0];
  return { index, length: m[0].length, path, line: suffix ? Number(suffix) : undefined };
}

/** Absolútne cesty pod koreňom projektu; koreň aj súbory môžu obsahovať medzery. */
function rootedRefs(text: string, root: string): FileRef[] {
  const base = root.replace(/[\\/]+$/, "");
  if (!base) return [];
  const rootRe = base.split(/[\\/]+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(String.raw`[\\/]`);
  // Jediný lazy kvantifikátor: vyhrá najkratšia cesta končiaca príponou, za ktorou nasleduje koniec slova.
  const re = new RegExp(
    String.raw`${rootRe}[\\/](?:${PATH_CHAR}*?${EXT_LINE}|(?:${PATH_CHAR}*?[\\/])?${DOTFILE})(?=$|[\s,;'"${BACKTICK})\]]|[.:!?](?:\s|$))`,
    "giu",
  );
  return [...text.matchAll(re)].filter(m => !/[\p{L}\p{N}_]$/u.test(text.slice(0, m.index))).map(m => fileRef(m));
}

/** Kandidáti na cesty k súborom v riadku terminálu (napr. `src/main.ts:120`). Existenciu overí backend.
 *  S koreňom projektu rozpozná aj jeho absolútne cesty s medzerami. */
/**
 * Target of an OSC 8 hyperlink (Codex and Claude Code print links this way): a web page, or a local
 * file from a `file://` URI with an optional `#L12` line. Other schemes are not opened.
 */
export function hyperlinkTarget(uri: string): { url: string } | { path: string; line?: number } | undefined {
  // Agents sometimes link a URL together with the sentence's closing punctuation.
  uri = uri.replace(/[.,;:!?]+$/, "");
  let parsed: URL;
  try { parsed = new URL(uri); } catch { return undefined; }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return { url: uri };
  if (parsed.protocol !== "file:" || (parsed.host && parsed.host !== "localhost")) return undefined;
  let path: string;
  try { path = decodeURIComponent(parsed.pathname); } catch { return undefined; }
  // `file:////host/share` and backslashes would reach a UNC path: on Windows even checking whether
  // it exists connects to that server and sends the user's NTLM credentials.
  if (!path || path.includes("\\") || path.startsWith("//")) return undefined;
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  const line = /^#L(\d+)/.exec(parsed.hash)?.[1];
  return line ? { path, line: Number(line) } : { path };
}

export function findFileRefs(text: string, root?: string): FileRef[] {
  const out = root ? rootedRefs(text, root) : [];
  const taken = out.map(r => [r.index, r.index + r.length]);
  for (const m of text.matchAll(FILE_RE)) {
    const index = m.index ?? 0;
    if (taken.some(([a, b]) => index < b && index + m[0].length > a)) continue;
    // Časť URL nechávame na odkazy z webu.
    if (/[\w-]:\/{0,2}\S*$/.test(text.slice(0, index)) || /^\/\//.test(m[0])) continue;
    out.push(fileRef(m, index));
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Znak názvu priečinka; jednu medzeru pripustíme, ak za ňou pokračuje názov. */
const DIR_CHAR = String.raw`[^\s\\/:*?"<>|'${BACKTICK}()\[\]{},;]`;
/** Segment s medzerami; relatívna cesta má prvý segment bez nich, aby nepohltila slová pred sebou. */
const DIR_SEG = String.raw`${DIR_CHAR}(?:${DIR_CHAR}| (?=${DIR_CHAR}))*`;
const DIR_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])${DIR_SEG}(?:[\\/]${DIR_SEG})*[\\/]?` +
    String.raw`|${DIR_CHAR}+[\\/](?:${DIR_SEG}(?:[\\/]${DIR_SEG})*[\\/]?)?`,
  "gu",
);
const MAX_DIR_ALTERNATIVES = 6;

/**
 * Kandidáti na cesty k priečinkom v riadku terminálu (`C:\Users\a\out`, `/tmp/x`, `src/components/`).
 * Názov môže obsahovať medzery, preto každá skupina ponúka varianty od najdlhšieho; platí prvý,
 * ktorý backend nájde ako priečinok. Cesta musí obsahovať oddeľovač, inak by bolo odkazom každé slovo.
 */
export function findDirRefs(text: string): FileRef[][] {
  const groups: FileRef[][] = [];
  for (const m of text.matchAll(DIR_RE)) {
    const index = m.index ?? 0;
    if (/[\w-]:\/{0,2}\S*$/.test(text.slice(0, index)) || /^\/\//.test(m[0])) continue;
    if (/[\p{L}\p{N}_]$/u.test(text.slice(0, index))) continue;
    const alternatives: FileRef[] = [];
    let end = m[0].length;
    while (end > 0 && alternatives.length < MAX_DIR_ALTERNATIVES) {
      const path = m[0].slice(0, end).replace(/[.!?]+$/, "");
      if (/[\\/]/.test(path) && /[^\\/.]/.test(path)) alternatives.push({ index, length: path.length, path });
      end = m[0].lastIndexOf(" ", end - 1);
    }
    if (alternatives.length) groups.push(alternatives);
  }
  return groups;
}

export interface AgentStats {
  model?: string | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  contextTokens?: number | null;
  contextWindow?: number | null;
  limitUsedPercent?: number | null;
  limitWindowMinutes?: number | null;
}

/** 1234 → „1,2k“, 1234567 → „1,2M“. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const [v, unit] = n < 1_000_000 ? [n / 1000, "k"] : [n / 1_000_000, "M"];
  return `${v < 10 ? v.toFixed(1).replace(".", ",") : Math.round(v)}${unit}`;
}

/** Relácie projektu v poradí, ako ich používateľ usporiadal (nové pribúdajú na koniec). */
/** Bodky v zúženom paneli: skryté relácie len keď čakajú na teba (vtedy sa aj tak vrátia). */
export function railSessions(state: PersistedState, statusOf: (id: string) => Status): { project: Project; sessions: Session[] }[] {
  return orderedProjects(state.projects)
    .map(project => ({ project, sessions: sessionsOf(state, project.id).filter(s => !s.hidden || statusOf(s.id) === "needs-you") }))
    .filter(group => group.sessions.length);
}

export function sessionsOf(state: PersistedState, projectId: string): Session[] {
  return state.sessions.filter((s) => s.projectId === projectId);
}

/** Presunie reláciu pred alebo za cieľovú v tom istom projekte. */
export function moveSession(sessions: Session[], fromId: string, toId: string, after: boolean): Session[] {
  const from = sessions.find((s) => s.id === fromId);
  const to = sessions.find((s) => s.id === toId);
  if (!from || !to || from === to || from.projectId !== to.projectId) return sessions;
  const rest = sessions.filter((s) => s !== from);
  rest.splice(rest.indexOf(to) + (after ? 1 : 0), 0, from);
  return rest;
}

/** Relácia pre Ctrl+1–8 v poradí zoznamu (aj zo zbalených projektov, bez skrytých); Ctrl+9 je vždy posledná. */
export function sessionByNumber(state: PersistedState, n: number): Session | undefined {
  const all = orderedProjects(state.projects).flatMap((p) => sessionsOf(state, p.id)).filter((s) => !s.hidden);
  return n === 9 ? all.at(-1) : all[n - 1];
}

/** Poradie pre Quick Switch: naposledy použité hore. */
export function byRecent(sessions: Session[]): Session[] {
  return [...sessions].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

export function matches(s: Session, project: Project | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = `${s.title} ${project?.name ?? ""} ${PROVIDER_LABEL[s.provider]}`.toLowerCase();
  return q.split(/\s+/).every((part) => hay.includes(part));
}

export function folderName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** "html, .PDF  svg" → {"html", "pdf", "svg"} */
export function parseExtensions(list: string): Set<string> {
  return new Set(
    list
      .toLowerCase()
      .split(/[\s,;]+/)
      .map((e) => e.replace(/^\.+/, ""))
      .filter(Boolean),
  );
}

/** Má Ctrl+klik otvoriť súbor v predvolenej aplikácii? Spustiteľné súbory backend aj tak odmietne. */
export function opensInSystem(path: string, list: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && parseExtensions(list).has(name.slice(dot + 1).toLowerCase());
}

/** Cesta k súboru relatívne k priečinku projektu, alebo undefined, ak je mimo neho. */
export function relativePath(root: string, file: string): string | undefined {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root);
  const f = norm(file);
  if (f.length <= r.length + 1 || f[r.length] !== "/" || f.slice(0, r.length).toLowerCase() !== r.toLowerCase()) return undefined;
  return f.slice(r.length + 1);
}

/** Close explicitly, retaining only metadata for the last 20 closed sessions. */
export function archiveSession(state: PersistedState, id: string): void {
  const s = state.sessions.find((s) => s.id === id);
  if (!s) return;
  state.closedSessions = [{ ...s, stopped: true, resumeAfterShutdown: false, interrupted: false, hidden: false }, ...state.closedSessions.filter((x) => x.id !== id)].slice(0, 20);
  state.sessions = state.sessions.filter((s) => s.id !== id);
  state.ui.pinnedSessionIds = state.ui.pinnedSessionIds.filter((x) => x !== id);
  state.ui.paneSlots = state.ui.paneSlots.map(value => value === id ? null : value);
  if (state.ui.activeSessionId === id) state.ui.activeSessionId = byRecent(state.sessions)[0]?.id;
}

/** Removes a project with its sessions, closed sessions, templates and layouts; returns the removed session IDs. */
export function removeProjectState(state: PersistedState, projectId: string): string[] {
  const ids = new Set(state.sessions.filter((s) => s.projectId === projectId).map((s) => s.id));
  state.closedSessions = state.closedSessions.filter((s) => s.projectId !== projectId);
  state.ui.pinnedSessionIds = state.ui.pinnedSessionIds.filter((id) => !ids.has(id));
  state.ui.paneSlots = state.ui.paneSlots.map((id) => id !== null && ids.has(id) ? null : id);
  state.sessions = state.sessions.filter((s) => s.projectId !== projectId);
  state.templates = state.templates.filter((t) => t.projectId !== projectId);
  state.projects = state.projects.filter((p) => p.id !== projectId);
  state.savedLayouts = state.savedLayouts.filter((l) => l.projectId !== projectId);
  if (state.ui.activeSessionId && ids.has(state.ui.activeSessionId)) {
    state.ui.activeSessionId = state.ui.paneSlots.find((id) => id !== null) ?? byRecent(state.sessions)[0]?.id;
  }
  return [...ids];
}

export function restoreSession(state: PersistedState, id: string): Session | undefined {
  const s = state.closedSessions.find((s) => s.id === id);
  if (!s || !state.projects.some((p) => p.id === s.projectId) || state.sessions.some((x) => x.id === id)) return;
  state.closedSessions = state.closedSessions.filter((s) => s.id !== id);
  state.sessions.push(s);
  return s;
}

export function recordSessionExit(state: PersistedState, id: string, code: number | null, closing: boolean, systemShutdown = false): void {
  if (closing) { archiveSession(state, id); return; }
  const s = state.sessions.find((s) => s.id === id);
  if (s) { s.stopped = true; s.exitCode = code; s.resumeAfterShutdown = systemShutdown; }
}

/** Agents whose current step closing the app would interrupt; detached workers keep running. */
export function busyAgents(sessions: Session[], statusOf: (id: string) => Status, running: (id: string) => boolean): Session[] {
  return sessions.filter(s => s.provider !== "shell" && !s.background && running(s.id)
    && (statusOf(s.id) === "working" || statusOf(s.id) === "needs-you" || statusOf(s.id) === "background-task"));
}

/** Only a step in progress is interrupted; an open question merely warrants the quit warning. */
export function interruptedAgents(sessions: Session[], statusOf: (id: string) => Status, running: (id: string) => boolean): Session[] {
  return busyAgents(sessions, statusOf, running).filter(s => statusOf(s.id) === "working");
}

export function shouldAutoResume(s: Session, enabled: boolean): boolean {
  return enabled && (!s.stopped || s.resumeAfterShutdown === true);
}

/** Fixed slots preserve holes and order; missing/duplicate sessions never auto-fill. */
export function normalizePaneSlots(value: unknown[], available: ReadonlySet<string>): (string | null)[] {
  const seen = new Set<string>();
  return Array.from({ length: Math.min(8, Math.max(2, value.length)) }, (_, i) => {
    const id = value[i];
    if (typeof id !== "string" || !available.has(id) || seen.has(id)) return null;
    seen.add(id);
    return id;
  });
}

export function assignPaneSlot(slots: (string | null)[], index: number, id: string): (string | null)[] {
  if (index < 0 || index >= slots.length || slots.includes(id)) return slots;
  return slots.map((value, i) => i === index ? id : value);
}

export type PaneLayout = "grid" | "columns" | "rows";

/** Kam padla relácia pretiahnutá na panel: k jeho okraju, alebo do stredu (nahradí ho). */
export type PaneDrop = "left" | "right" | "top" | "bottom" | "center";

/** Strana panelu podľa polohy kurzora (0–1 v paneli): stred je vnútorná tretina. */
export function paneDropSide(x: number, y: number): PaneDrop {
  const edges: [PaneDrop, number][] = [["left", x], ["right", 1 - x], ["top", y], ["bottom", 1 - y]];
  const [side, distance] = edges.reduce((a, b) => b[1] < a[1] ? b : a);
  return distance > 1 / 3 ? "center" : side;
}

/**
 * Relácia pretiahnutá na panel `target`: vloží sa vedľa neho (alebo ho nahradí) a zapne sa mriežka.
 * Viditeľné panely sú `visible` (bez prázdnych); null = nedá sa (viac ako 8 panelov alebo neznámy cieľ).
 */
export function dropOnPane(visible: readonly string[], layout: PaneLayout, dragged: string, target: string, side: PaneDrop):
  { paneLayout: PaneLayout; paneSlots: string[] } | null {
  if (dragged === target || !visible.includes(target)) return null;
  if (side === "center") {
    const from = visible.indexOf(dragged);
    const slots = visible.map((id, i) => id === target ? dragged : i === from ? target : id);
    return { paneLayout: slots.length > 1 ? layout : "columns", paneSlots: slots };
  }
  const rest = visible.filter(id => id !== dragged);
  const index = rest.indexOf(target) + (side === "right" || side === "bottom" ? 1 : 0);
  const slots = [...rest.slice(0, index), dragged, ...rest.slice(index)];
  if (slots.length > 8) return null;
  const across = side === "left" || side === "right" ? "columns" : "rows";
  const paneLayout = slots.length === 2 || layout === across ? across : "grid";
  return { paneLayout, paneSlots: slots };
}

/** Normalized tracks, with a minimum 10% share so a pane cannot disappear. */
export function paneWeights(value: unknown, count: number): number[] {
  const equal = () => Array.from({ length: count }, () => 1 / count);
  if (!Array.isArray(value) || value.length !== count || value.some(v => typeof v !== "number" || !Number.isFinite(v) || v <= 0)) return equal();
  const sum = value.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum)) return equal();
  const normalized = value.map(v => v / sum);
  return normalized.some(v => v < 0.099999) ? equal() : normalized;
}

/** Moving a boundary changes only its adjacent tracks. Position is a fraction of usable space. */
export function resizePaneTracks(weights: number[], boundary: number, position: number): number[] {
  if (boundary < 0 || boundary >= weights.length - 1 || !Number.isFinite(position)) return weights;
  const next = [...weights];
  const before = weights.slice(0, boundary).reduce((a, b) => a + b, 0);
  const pair = weights[boundary] + weights[boundary + 1];
  next[boundary] = Math.max(0.1, Math.min(pair - 0.1, position - before));
  next[boundary + 1] = pair - next[boundary];
  return next;
}

export function paneGeometry(mode: PaneLayout, count: number) {
  const columns = mode === "columns" ? count : mode === "rows" ? 1 : Math.min(count, Math.max(2, Math.ceil(count / 2)));
  const rows = mode === "rows" ? count : mode === "columns" ? 1 : Math.ceil(count / columns);
  return {
    columns, rows,
    xKey: mode === "grid" ? (columns > 2 ? `grid-x-${columns}` : "grid-x") : `${mode}-${count}`,
    yKey: mode === "grid" ? "grid-y" : `${mode}-${count}`,
    cells: Array.from({ length: count }, (_, i) => ({
      column: (i % columns) * 2 + 1,
      row: Math.floor(i / columns) * 2 + 1,
      span: mode === "grid" && i === count - 1 ? (columns - i % columns) * 2 - 1 : 1,
    })),
  };
}

export function nextAttention(sessions: Session[], statuses: ReadonlyMap<string, Status>, active?: string): string | undefined {
  const ids = sessions.filter((s) => ATTENTION.has(statuses.get(s.id) ?? "sleeping")).map((s) => s.id);
  return ids.length ? ids[(ids.indexOf(active ?? "") + 1) % ids.length] : undefined;
}

/** Validate before constructing new settings; callers commit only successful results. */
export function settingsDraft(current: Settings, changes: Partial<Settings>, editor: Partial<Settings> | string): Settings | string {
  return typeof editor === "string" ? editor : { ...current, ...changes, ...editor };
}

/** Serialize discovery and invalidate results when a launch is replaced or removed. */
export function createDiscovery(now: () => number = () => performance.now()) {
  const entries = new Map<string, { path: string; ambiguous: boolean; delay: number; retryAt: number }>();
  let busy = false;
  return {
    add(id: string, path: string) {
      const entry = { path, ambiguous: false, delay: 3000, retryAt: 0 };
      for (const [otherId, other] of entries) {
        if (otherId !== id && other.path === path) other.ambiguous = entry.ambiguous = true;
      }
      entries.set(id, entry);
    },
    delete(id: string) { entries.delete(id); },
    async run(lookup: (id: string, current: () => boolean) => Promise<void>) {
      if (busy) return;
      busy = true;
      try {
        for (const [id, entry] of [...entries]) {
          const current = () => entries.get(id) === entry && !entry.ambiguous;
          if (!current() || now() < entry.retryAt) continue;
          try {
            await lookup(id, current);
          } finally {
            if (current()) {
              entry.retryAt = now() + entry.delay;
              entry.delay = Math.min(entry.delay * 2, 30_000);
            }
          }
        }
      } finally { busy = false; }
    },
  };
}

/** Farebné témy; farby sú v `theme.ts`. */
export const THEME_IDS = ["dark", "oled", "nord", "solarized"] as const;
export type ThemeId = (typeof THEME_IDS)[number];
export const normalizeTheme = (id: unknown): ThemeId =>
  (THEME_IDS as readonly unknown[]).includes(id) ? id as ThemeId : "dark";

export const MAX_SCROLLBACK = 100_000;
/**
 * Písmo s pevnou šírkou pre terminál, editor a šablóny. Vo WebKite na macu `"SF Mono"` podľa mena
 * nenájde a holé `monospace` je Courier; `ui-monospace` dá SF Mono. Chromium na Windows ho ignoruje.
 */
export function monoFontStack(mac: boolean): string {
  return mac ? "ui-monospace, Menlo, monospace" : '"Cascadia Mono", "Cascadia Code", Consolas, monospace';
}

export function normalizeScrollback(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_SCROLLBACK, Math.round(value))) : DEFAULT_SETTINGS.terminalScrollback;
}

// App actions share one binding registry. Empty strings explicitly disable bindings.
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 32;
export function normalizeFontSize(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(value))) : 13;
}

export const ACTION_DEFAULTS = {
  palette: 'Mod+Shift+P', switch: 'Mod+K', grid: 'Mod+G',
  search: 'Mod+Shift+F', templates: 'Mod+Shift+T', attention: 'Mod+Shift+A', zoom: 'Mod+Shift+Enter',
  session1: 'Mod+1', session2: 'Mod+2', session3: 'Mod+3', session4: 'Mod+4',
  session5: 'Mod+5', session6: 'Mod+6', session7: 'Mod+7', session8: 'Mod+8', session9: 'Mod+9',
  fontIncrease: 'Mod+Plus', fontDecrease: 'Mod+Minus', fontReset: 'Mod+0',
  settings: '', shortcuts: '', layouts: '', notifications: '', history: '', editor: '', sidebar: '',
  addProject: '', claude: '', codex: '', antigravity: '', shell: '',
} as const;
export type ActionId = keyof typeof ACTION_DEFAULTS;
export const ACTION_IDS = Object.keys(ACTION_DEFAULTS) as ActionId[];
export type Shortcuts = Partial<Record<ActionId, string>>;
// Outside macOS, Mod is Ctrl: bare Ctrl+K/G belong to the terminal (kill-line, Claude's external editor).
const NON_MAC_DEFAULTS: Partial<Record<ActionId, string>> = { switch: 'Mod+Shift+K', grid: 'Mod+Shift+G' };
export function bindingFor(id: ActionId, bindings: Shortcuts, mac: boolean): string {
  return bindings[id] ?? (mac ? undefined : NON_MAC_DEFAULTS[id]) ?? ACTION_DEFAULTS[id];
}
export function validBinding(value: unknown): value is string {
  return typeof value === 'string' && (value === '' || /^Mod\+(Shift\+)?([A-Z0-9]|Plus|Minus|Enter|F(?:[1-9]|1[0-2]))$/.test(value)
    && !['Mod+Shift+Plus', 'Mod+Shift+Minus', 'Mod+C', 'Mod+V', 'Mod+X', 'Mod+Q', 'Mod+W', 'Mod+Z', 'Mod+Shift+C', 'Mod+Shift+V'].includes(value));
}
export function shortcutConflict(bindings: Shortcuts, mac: boolean): ActionId | undefined {
  const seen = new Set<string>();
  for (const id of ACTION_IDS) {
    const value = bindingFor(id, bindings, mac);
    if (value && seen.has(value)) return id;
    if (value) seen.add(value);
  }
  return undefined;
}
export function parseShortcuts(value: unknown): Shortcuts {
  if (!isObj(value)) return {};
  const result: Shortcuts = {};
  for (const id of ACTION_IDS) if (validBinding(value[id])) result[id] = value[id];
  // Added defaults must not override an older custom assignment.
  for (const id of ['fontIncrease', 'fontDecrease', 'fontReset'] as const) {
    if (result[id] === undefined && Object.values(result).includes(ACTION_DEFAULTS[id])) result[id] = '';
  }
  // Platform defaults differ: a custom binding taken from one platform pins the other's default.
  for (const [id, value] of Object.entries(NON_MAC_DEFAULTS) as [ActionId, string][]) {
    if (result[id] !== undefined) continue;
    const used = Object.values(result);
    if (used.includes(value)) result[id] = ACTION_DEFAULTS[id];
    else if (used.includes(ACTION_DEFAULTS[id])) result[id] = value;
  }
  // Invalid saved collisions must never make dispatch depend on object order.
  return shortcutConflict(result, true) || shortcutConflict(result, false) ? {} : result;
}
export interface ShortcutEvent {
  key: string; code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean;
  isComposing?: boolean; getModifierState?: (key: string) => boolean;
}
/** Mod is Cmd on macOS and Ctrl elsewhere; the other key always reaches the terminal. */
export function bindingFromEvent(e: ShortcutEvent, mac: boolean): string | undefined {
  if (e.isComposing || e.getModifierState?.('AltGraph') || e.altKey || !(mac ? e.metaKey : e.ctrlKey) || (e.ctrlKey && e.metaKey)) return;
  // Symbol keys normalize Shift needed to type +; digit-row navigation stays layout-independent.
  if (e.code === 'NumpadAdd' || e.code === 'Equal' || (e.key === '+' && !/^Digit/.test(e.code))) return 'Mod+Plus';
  if (e.code === 'NumpadSubtract' || e.key === '-') return 'Mod+Minus';
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
  const key = digit?.[1] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key);
  const binding = `Mod+${e.shiftKey ? 'Shift+' : ''}${key}`;
  return validBinding(binding) && binding ? binding : undefined;
}
export function shortcutAction(e: ShortcutEvent, bindings: Shortcuts, mac: boolean): ActionId | undefined {
  const binding = bindingFromEvent(e, mac);
  return binding ? ACTION_IDS.find(id => bindingFor(id, bindings, mac) === binding) : undefined;
}

/** Preserve UTF-8 BOM and uniform line endings; reject ambiguous conversions. */
export function textFileFormat(raw: string): { bom: string; separator: string; text: string } | undefined {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = raw.slice(bom.length);
  const normalized = body.replace(/\r\n/g, "\n");
  if (body.includes("\0") || normalized.includes("\r") || (body.includes("\r\n") && body.replace(/\r\n/g, "").includes("\n"))) return undefined;
  return { bom, separator: body.includes("\r\n") ? "\r\n" : "\n", text: normalized };
}

export function isMarkdown(file: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(file);
}

/** Režim vstavaného editora pre odkaz z terminálu: Markdown podľa nastavenia, inak úprava. */
export function linkEditorMode(file: string, settings: Pick<Settings, "markdownOpen">): "preview" | "edit" {
  return isMarkdown(file) ? settings.markdownOpen : "edit";
}

/** System file associations take precedence over the preferred text editor. */
export function fileOpenTarget(file: string, settings: Settings): "system" | "builtin" | "external" {
  return opensInSystem(file, settings.systemOpenExts) ? "system" : settings.fileEditor;
}

/** Wheel steps for apps that own the scroll (alternate screen or mouse tracking), where xterm.js
 * sends one arrow key or wheel report per DOM event. A mouse notch scrolls three lines like native
 * terminals; small trackpad deltas stay single steps so xterm keeps accumulating them. */
export function appWheelSteps(deltaY: number, deltaMode: number): number {
  const size = Math.abs(deltaY);
  if (size === 0) return 0;
  if (deltaMode === 1) return Math.min(10, Math.max(1, Math.round(size)));
  if (deltaMode === 2) return 10;
  return size < 50 ? 1 : Math.min(10, Math.max(3, Math.round(size / 100) * 3));
}

/** Straty WebGL kontextov tesne po sebe sú jeden pád GPU (stratia ho všetky terminály naraz). */
export const WEBGL_LOSS_CLUSTER_MS = 1000;
/** Toľko pádov GPU za WEBGL_LOSS_WINDOW_MS a terminály ostanú na DOM rendereri až do reštartu. */
export const WEBGL_MAX_LOSSES = 3;
export const WEBGL_LOSS_WINDOW_MS = 10 * 60_000;
/** Pokusy o návrat k WebGL po páde. Chromium po druhom páde do 2 minút WebGL pre stránku
 * zablokuje (`getContext` vracia null), preto pokusy pokrývajú ~5 minút. */
export const WEBGL_RETRY_DELAYS_MS = [2000, 5000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000];

/** Pripíše pád GPU k nedávnym; straty z toho istého pádu sa nezdvoja. */
export function recordWebglLoss(losses: readonly number[], now: number): number[] {
  const recent = losses.filter(at => now - at < WEBGL_LOSS_WINDOW_MS);
  const last = recent[recent.length - 1];
  return last !== undefined && now - last < WEBGL_LOSS_CLUSTER_MS ? recent : [...recent, now];
}

export function webglGivenUp(losses: readonly number[], now: number): boolean {
  return losses.filter(at => now - at < WEBGL_LOSS_WINDOW_MS).length >= WEBGL_MAX_LOSSES;
}

/** Začiatok nového ťahu agenta; návrat po povolení (`needs-you`) je ten istý ťah. */
export function isTurnStart(previous: Status, next: Status): boolean {
  return next === "working" && previous !== "working" && previous !== "needs-you";
}

export interface DiffLine { kind: "add" | "del" | "hunk" | "context" | "note"; text: string }

/** Riadky jednotného diffu jedného súboru na zobrazenie; hlavičky (`diff --git`, `index`, `---`, `+++`) vynechá. */
export function diffLines(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let body = false;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) { body = true; out.push({ kind: "hunk", text: line }); }
    else if (!body) { if (line.startsWith("Binary files")) out.push({ kind: "note", text: line }); }
    else out.push({ kind: line[0] === "+" ? "add" : line[0] === "-" ? "del" : line[0] === "\\" ? "note" : "context", text: line });
  }
  return out;
}
