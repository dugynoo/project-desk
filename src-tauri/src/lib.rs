mod text_editor;
mod background;
mod antigravity;
mod codex;
mod cli;
mod conversations;
mod editors;
mod error;
mod files;
mod fsutil;
mod git;
pub mod hooks;
pub mod hook_relay;
pub mod agent_mcp;
mod job;
mod pty;
mod remote;
mod persistence;
mod usage;
mod shutdown;
mod updates;
mod instance;
mod file_drop;
#[cfg(target_os = "linux")]
mod webkit_nvidia;
mod clipboard;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{Manager, RunEvent, State};

use pty::{PtyManager, SpawnRequest};

struct AppState {
    pty: PtyManager,
    hooks: Option<hooks::HookServer>,
    state_file: PathBuf,
    state_write: Mutex<()>,
    usage: Arc<usage::Watcher>,
    editors: Mutex<Option<Vec<editors::Found>>>,
    remote: Arc<remote::hub::Hub>,
    /// Async zámok: `remote_configure` čaká na uvoľnenie portu a štart servera.
    remote_server: tokio::sync::Mutex<remote::Control>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    platform: &'static str,
    hooks_enabled: bool,
    state_file: String,
    /// Aktualizácie hľadá len vydaná verzia, dev build (`tauri.dev.json`) nie.
    updates: bool,
    automatic_updates: bool,
    /// Codex can get the agent MCP server per launch (no `'` in the executable or endpoint path).
    codex_agent_tools: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnArgs {
    #[serde(default)]
    background: bool,
    claude_command: Option<String>,
    output_id: String,
    provider: Option<String>,
    id: String,
    cwd: String,
    command: Option<String>,
    shell: Option<String>,
    cols: u16,
    rows: u16,
    #[serde(default)]
    agent: bool,
}

#[tauri::command]
fn app_info(app: tauri::AppHandle, state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        platform: std::env::consts::OS,
        hooks_enabled: state.hooks.is_some(),
        state_file: state.state_file.to_string_lossy().into_owned(),
        updates: !cfg!(debug_assertions)
            && !app.config().identifier.ends_with(".dev"),
        automatic_updates: updates::automatic_updates(),
        codex_agent_tools: state.hooks.as_ref().is_some_and(|h| hooks::codex_mcp_supported(&h.executable, &h.endpoint_path)),
    }
}

// Disk I/O with fsync: keep it off the main thread, which also handles terminal input.
#[tauri::command(async)]
fn load_state(state: State<'_, AppState>) -> Result<persistence::Loaded, String> {
    let _guard = state.state_write.lock().map_err(error::internal)?;
    persistence::load(&state.state_file)
}

#[tauri::command(async)]
fn save_state(state: State<'_, AppState>, json: String) -> Result<(), String> {
    let _guard = state.state_write.lock().map_err(error::internal)?;
    persistence::save(&state.state_file, &json)
}

#[tauri::command(async)]
fn list_backups(state: State<'_, AppState>) -> Result<Vec<persistence::Backup>, String> {
    let _guard = state.state_write.lock().map_err(error::internal)?;
    Ok(persistence::backups(&state.state_file))
}

#[tauri::command(async)]
fn restore_backup(state: State<'_, AppState>, name: String) -> Result<(), String> {
    let _guard = state.state_write.lock().map_err(error::internal)?;
    persistence::schedule_restore(&state.state_file, &name)
}

#[tauri::command]
fn shutdown_pending(app: tauri::AppHandle) -> Vec<String> {
    shutdown::pending(&app)
}

#[tauri::command]
fn shutdown_ready(app: tauri::AppHandle, id: String, saved: bool) {
    shutdown::complete(&app, &id, saved);
}

#[tauri::command]
fn shutdown_defer(app: tauri::AppHandle, id: String) -> bool {
    shutdown::defer(&app, &id)
}

/// The variable that gives an agent session its messaging tools, with a new key for this launch
/// (in a private file) that becomes the session's only identity at `/agent`. The agent's command
/// already names the variable, so a config or key that cannot be written fails the launch instead
/// of starting the agent with an option error.
fn agent_tools_env(h: &hooks::HookServer, provider: Option<&str>, id: &str) -> Result<Option<(String, String)>, String> {
    let failed = |e: String| format!("pty.mcpConfigFailed: {e}");
    let key = hooks::new_agent_key();
    let env = match provider {
        Some("claude") => {
            let key_file = hooks::write_agent_key(&h.mcp_dir, id, &key).map_err(failed)?;
            let path = hooks::write_mcp_config(&h.mcp_dir, &h.executable, &h.endpoint_path, id, &key_file).map_err(failed)?;
            Some((hooks::MCP_CONFIG_ENV.to_owned(), path.to_string_lossy().into_owned()))
        }
        Some("codex") if hooks::codex_mcp_supported(&h.executable, &h.endpoint_path) => {
            let key_file = hooks::write_agent_key(&h.mcp_dir, id, &key).map_err(failed)?;
            hooks::mcp_codex_override(&h.executable, &h.endpoint_path, &key_file)
                .map(|value| (hooks::CODEX_MCP_ENV.to_owned(), value))
        }
        _ => None,
    };
    if env.is_some() { h.agent_keys.insert(id, key); }
    Ok(env)
}

#[tauri::command]
async fn pty_spawn(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    args: SpawnArgs,
    on_output: Channel<pty::OutputChunk>,
) -> Result<Option<background::Prepared>, String> {
    if !std::path::Path::new(&args.cwd).is_dir() {
        return Err(format!("project.missingFolder: {}", args.cwd));
    }
    // Refused before the agent key is touched: the running launch keeps its tools.
    if state.pty.is_running(&args.id) { return Err("pty.alreadyRunning".into()); }
    let mut env = vec![(hooks::SESSION_ENV.to_owned(), args.id.clone())];
    let mut key_issued = false;
    if let Some(h) = &state.hooks {
        if args.provider.as_deref() == Some("antigravity") {
            let home = app.path().home_dir().map_err(error::internal)?;
            antigravity::install(Path::new(&args.cwd), &home)
                .map_err(|e| format!("antigravity.setupFailed: {e}"))?;
        }
        env.push((hooks::TOKEN_ENV.to_owned(), h.token.clone()));
        env.push((hooks::PORT_ENV.to_owned(), h.port.to_string()));
        env.push((hooks::SETTINGS_ENV.to_owned(), h.settings_path.to_string_lossy().into_owned()));
        env.push((hooks::CODEX_HOOKS_ENV.to_owned(), hooks::codex_hooks_override(&h.executable, Path::new(&args.cwd))));
        env.push((hooks::CWD_ENV.to_owned(), args.cwd.clone()));
        // A new launch ends the previous one's key, also when the session is no longer an agent.
        h.agent_keys.revoke(&args.id);
        // Agent messaging tools only for sessions the frontend marks as agent sessions.
        if args.agent && uuid::Uuid::parse_str(&args.id).is_ok() {
            let tools = agent_tools_env(h, args.provider.as_deref(), &args.id)?;
            key_issued = tools.is_some();
            env.extend(tools);
        }
    }
    let id = args.id.clone();
    let launched: Result<Option<background::Prepared>, String> = async {
        let prepared = if args.background {
            if args.provider.as_deref() != Some("claude") || state.hooks.is_none() { return Err("background.unsupportedCommand".into()); }
            let dir = state.state_file.parent().ok_or_else(|| error::internal("missing state directory"))?.to_owned();
            let home = app.path().home_dir().map_err(error::internal)?;
            let id = args.id.clone(); let cwd = PathBuf::from(&args.cwd);
            let command = args.claude_command.clone().unwrap_or_default();
            Some(tauri::async_runtime::spawn_blocking(move || background::prepare(&dir, &home, &id, &cwd, &command)).await.map_err(error::internal)??)
        } else { None };
        // Codex exits after updating itself; run the same command (and conversation) again.
        let mut command = args.command;
        if args.provider.as_deref() == Some("codex") {
            let shell = args.shell.as_deref().filter(|s| !s.trim().is_empty());
            if let Some((program, wrapped)) = command.as_deref().and_then(|c| {
                Some((cli::executable(c, "codex")?.to_owned(), pty::rerun_after_update(c, shell)?))
            }) {
                env.push((hooks::CODEX_PROGRAM_ENV.to_owned(), program));
                command = Some(wrapped);
            }
        }
        let req = SpawnRequest {
            direct: prepared.as_ref().map(|p| (p.program.clone(), vec!["attach".into(), p.job_id.clone()])) ,
            id: args.id,
            output_id: args.output_id,
            cwd: args.cwd,
            command,
            shell: args.shell.filter(|s| !s.trim().is_empty()),
            env,
            cols: args.cols,
            rows: args.rows,
        };
        let pty = state.pty.clone();
        tauri::async_runtime::spawn_blocking(move || pty.spawn(app, req, on_output)).await.map_err(error::internal)??;
        Ok(prepared)
    }.await;
    // A launch that did not start leaves no usable key or key file behind.
    if launched.is_err() && key_issued {
        if let Some(h) = &state.hooks {
            h.agent_keys.revoke(&id);
            hooks::remove_mcp_config(&h.mcp_dir, &id);
        }
    }
    launched
}

#[tauri::command]
fn pty_output_ack(state: State<'_, AppState>, output_id: String, through: u64) {
    state.pty.acknowledge_output(&output_id, through);
}

#[tauri::command]
fn pty_output_cancel(state: State<'_, AppState>, output_id: String) {
    state.pty.cancel_output(&output_id);
}

#[tauri::command]
fn pty_write(state: State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    state.pty.write(&id, &data)
}

#[tauri::command]
fn pty_resize(state: State<'_, AppState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    state.pty.resize(&id, cols, rows)?;
    // Okno si veľkosť vzalo späť od mobilu.
    state.remote.size().desktop(&id);
    Ok(())
}

fn remote_dir(state: &AppState) -> Result<PathBuf, String> {
    state.state_file.parent().map(Path::to_path_buf).ok_or_else(|| "remote.startFailed: missing config directory".into())
}

/// Tailscale CLI môže trvať sekundy; nikdy nie na vlákne IPC.
async fn detect_tailnet(port: u16) -> Option<remote::tailscale::Tailnet> {
    tauri::async_runtime::spawn_blocking(move || remote::tailscale::detect(port)).await.ok().flatten()
}

/// Po štarte PC sa Tailscale často pripojí až po appke. Kým adresa chýba, zisťujeme ju znova,
/// inak by server mobil odmietal až do otvorenia Nastavení. CLI sa spúšťa len v tomto stave.
async fn retry_tailnet(app: tauri::AppHandle) {
    const EVERY: std::time::Duration = std::time::Duration::from_secs(20);
    loop {
        tokio::time::sleep(EVERY).await;
        let state = app.state::<AppState>();
        let port = {
            let control = state.remote_server.lock().await;
            if control.server.is_none() || !control.needs_tailnet() {
                continue;
            }
            control.port
        };
        // Bez zámku: CLI môže trvať sekundy a nastavenia medzitým smú server zmeniť.
        let Some(tailnet) = detect_tailnet(port).await else { continue };
        let mut control = state.remote_server.lock().await;
        if control.port != port || !control.needs_tailnet() {
            continue;
        }
        control.tailnet = Some(tailnet);
        if let Some(server) = &control.server {
            server.set_allowed_origins(control.allowed_origins());
        }
    }
}

/// Spustí server s aktuálnym nastavením; pri chybe ostane hub vypnutý a zvyšok appky beží ďalej.
async fn start_remote(app: &tauri::AppHandle, state: &AppState, control: &mut remote::Control) -> Result<(), String> {
    let result = async {
        let token = match control.token.clone() {
            Some(token) => token,
            None => {
                let dir = remote_dir(state)?;
                let token = tauri::async_runtime::spawn_blocking(move || remote::config::load_or_create_token(&dir))
                    .await.map_err(|e| format!("remote.startFailed: {e}"))?
                    .map_err(|e| format!("remote.startFailed: {e}"))?;
                control.token = Some(token.clone());
                token
            }
        };
        remote::server::start(remote::server::ServerOpts {
            port: control.port,
            token,
            allowed_origins: control.allowed_origins(),
            hub: state.remote.clone(),
            pty: Arc::new(state.pty.clone()),
            assets: remote::assets(app.clone()),
            events: remote::events(app.clone()),
            heartbeat: remote::server::Heartbeat::default(),
        }).await
    }.await;
    match result {
        Ok(running) => {
            control.server = Some(running);
            Ok(())
        }
        Err(e) => {
            state.remote.set_enabled(false);
            Err(e)
        }
    }
}

/// Zastaví starý server a pri `enabled` spustí nový; bezpečné volať opakovane.
#[tauri::command]
async fn remote_configure(app: tauri::AppHandle, state: State<'_, AppState>, enabled: bool, port: u16, address: String) -> Result<remote::RemoteStatus, String> {
    if enabled && port < 1024 {
        return Err("remote.badPort".into());
    }
    let mut control = state.remote_server.lock().await;
    if let Some(old) = control.server.take() {
        old.stop_and_wait().await;
    }
    control.enabled = enabled;
    control.port = port;
    control.address = address;
    // Vypnutie zmaže históriu a vypnutý hub nič nezaznamená.
    state.remote.set_enabled(enabled);
    // Fotky z mobilu nečakajú na ďalšie nahratie, aby sa upratali.
    tauri::async_runtime::spawn_blocking(|| remote::upload::cleanup(&remote::upload::dir()));
    if !enabled {
        control.tailnet = None;
        return Ok(control.status());
    }
    control.tailnet = detect_tailnet(port).await;
    start_remote(&app, &state, &mut control).await?;
    Ok(control.status())
}

#[tauri::command]
async fn remote_status(state: State<'_, AppState>) -> Result<remote::RemoteStatus, String> {
    let mut control = state.remote_server.lock().await;
    // Vypnutá funkcia nespúšťa ani Tailscale CLI.
    if control.enabled {
        control.tailnet = detect_tailnet(control.port).await;
        // Bežiaci server musí prijať aj novo zistenú adresu, inak by párovací QR viedol na 403.
        if let Some(server) = &control.server {
            server.set_allowed_origins(control.allowed_origins());
        }
    }
    Ok(control.status())
}

/// Nový párovací token: staré sockety sa zavrú a server ďalej prijíma len nový.
#[tauri::command]
async fn remote_new_token(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<remote::RemoteStatus, String> {
    let mut control = state.remote_server.lock().await;
    let dir = remote_dir(&state)?;
    let token = tauri::async_runtime::spawn_blocking(move || remote::config::new_token(&dir))
        .await.map_err(|e| format!("remote.startFailed: {e}"))?
        .map_err(|e| format!("remote.startFailed: {e}"))?;
    control.token = Some(token);
    state.remote.revoke();
    // Odpojené mobily už nemajú dostávať ani notifikácie.
    {
        use tauri::Emitter;
        let _ = app.emit("remote-revoked", ());
    }
    if let Some(old) = control.server.take() {
        old.stop_and_wait().await;
        start_remote(&app, &state, &mut control).await?;
    }
    Ok(control.status())
}

#[tauri::command]
fn remote_publish(
    state: State<'_, AppState>,
    snapshot: serde_json::Value,
    chat_sources: std::collections::HashMap<String, remote::chat::ChatSource>,
) {
    // Zdroje pred snímkom: mobil po novom snímku hneď otvára chat.
    state.remote.set_chat_sources(chat_sources);
    state.remote.publish_snapshot(snapshot);
}

/// Web Push na spárovaný mobil; obsah zašifroval desktop, Rust ho len pošle push službe.
#[tauri::command]
async fn remote_push(endpoint: String, authorization: String, body: String, urgent: bool) -> Result<u16, String> {
    remote::push::send(&endpoint, &authorization, &body, urgent).await
}

#[tauri::command]
async fn pty_kill(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let dir = state.state_file.parent().ok_or_else(|| error::internal("missing state directory"))?.to_owned();
    let owned_id = id.clone();
    tauri::async_runtime::spawn_blocking(move || background::stop(&dir, &owned_id)).await.map_err(error::internal)??;
    if let Some(h) = &state.hooks {
        hooks::remove_mcp_config(&h.mcp_dir, &id);
        h.agent_keys.revoke(&id);
    }
    state.pty.kill(&id)
}

/// Nainštalované editory; výsledok sa zapamätá pre `open_in_editor`.
#[tauri::command]
async fn list_editors(state: State<'_, AppState>) -> Result<Vec<editors::Found>, String> {
    let found = tauri::async_runtime::spawn_blocking(editors::detect).await.map_err(error::internal)?;
    *state.editors.lock().unwrap() = Some(found.clone());
    Ok(found)
}

/// Otvorí priečinok alebo súbor v editore, voliteľne na konkrétnom riadku. Bez shellu.
#[tauri::command]
async fn open_in_editor(
    state: State<'_, AppState>,
    editor: editors::Choice,
    path: String,
    line: Option<u32>,
) -> Result<(), String> {
    let cached = state.editors.lock().unwrap().clone();
    let installed = match cached {
        Some(list) => list,
        None => {
            let list = tauri::async_runtime::spawn_blocking(editors::detect).await.map_err(error::internal)?;
            *state.editors.lock().unwrap() = Some(list.clone());
            list
        }
    };
    let (program, args) = editors::resolve(&editor, &installed, &path, line)?;
    editors::launch(&program, &args)
}

/// Pred aktualizáciou (`true`) pustí nové procesy z Job Objectu, aby inštalátor prežil
/// ukončenie aplikácie. Ak aktualizácia zlyhá, frontend to vráti (`false`).
#[tauri::command]
fn prepare_update(on: bool) -> Result<(), String> {
    job::let_new_processes_out(on)
}

/// Súbor v predvolenej aplikácii systému (HTML v prehliadači…). Spustiteľné súbory odmietne.
#[tauri::command]
async fn text_open(path: String) -> Result<text_editor::Document, String> {
    tauri::async_runtime::spawn_blocking(move || text_editor::open(&path)).await.map_err(error::internal)?
}
#[tauri::command]
async fn text_save(path: String, expected: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || text_editor::save(&path, &expected, &text)).await.map_err(error::internal)?
}

#[tauri::command]
async fn open_file_default(path: String) -> Result<(), String> {
    files::open_default(&path)
}

/// Ukáže súbor v Prieskumníkovi, Finderi alebo správcovi súborov.
#[tauri::command]
async fn reveal_file(path: String) -> Result<(), String> {
    files::reveal(&path)
}

/// Otvorí priečinok projektu v správcovi súborov.
#[tauri::command]
async fn open_folder(path: String) -> Result<(), String> {
    files::open_folder(&path)
}

#[tauri::command]
async fn project_exists(path: String, existing: Vec<String>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || files::project_exists(&path, &existing))
        .await.map_err(error::internal)?
}

/// Cesta z výstupu terminálu → existujúci súbor (relatívne k projektu alebo absolútne).
#[tauri::command(async)]
fn resolve_file(cwd: String, candidate: String) -> Option<String> {
    if candidate.len() > 1024 || leaves_drive(&candidate) {
        return None;
    }
    let mut c = candidate.as_str();
    // Git diff píše `a/cesta` a `b/cesta`.
    for prefix in ["a/", "b/", "./"] {
        if let Some(rest) = c.strip_prefix(prefix) {
            if !leaves_drive(rest) && Path::new(&cwd).join(rest).is_file() {
                c = rest;
            }
        }
    }
    let p = Path::new(&cwd).join(c);
    p.is_file().then(|| p.to_string_lossy().into_owned())
}

/// Cesta k priečinku z výstupu terminálu → existujúci priečinok (relatívne k projektu alebo absolútne).
#[tauri::command(async)]
fn resolve_dir(cwd: String, candidate: String) -> Option<String> {
    if candidate.len() > 1024 || leaves_drive(&candidate) {
        return None;
    }
    let p = Path::new(&cwd).join(&candidate);
    p.is_dir().then(|| p.to_string_lossy().into_owned())
}

/// Windows: a UNC or device path (`\\host\share`) replaces the project directory when joined, and
/// even `is_file()` on it connects to that host and sends the user's NTLM credentials. Terminal
/// output decides these candidates, so only drive and relative paths are resolved.
fn leaves_drive(candidate: &str) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if let Some(Component::Prefix(p)) = Path::new(candidate).components().next() {
            return !matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_));
        }
    }
    #[cfg(not(windows))]
    let _ = candidate;
    false
}

/// Delivers the frontend's answer to a pending agent messaging tool call (matched by request ID).
#[tauri::command]
fn agent_tool_reply(request_id: String, result: serde_json::Value) {
    hooks::agent_tool_reply(&request_id, result);
}

#[tauri::command]
async fn agent_retain(state: State<'_, AppState>, active_ids: Vec<String>) -> Result<(), String> {
    let watcher = state.usage.clone();
    tauri::async_runtime::spawn_blocking(move || watcher.retain(&active_ids)).await.map_err(error::internal)
}

/// Tokeny a stav agenta z jeho session súboru.
#[tauri::command]
async fn agent_poll(state: State<'_, AppState>, provider: String, agent_id: String, generation: u64) -> Result<Option<usage::Poll>, String> {
    let provider = match provider.as_str() {
        "claude" => usage::Provider::Claude,
        "codex" => usage::Provider::Codex,
        _ => return Ok(None),
    };
    let watcher = state.usage.clone();
    tauri::async_runtime::spawn_blocking(move || watcher.poll(provider, &agent_id, generation)).await.map_err(error::internal)
}

#[tauri::command]
async fn list_conversations(provider: String, cwd: String) -> Vec<conversations::Conversation> {
    tauri::async_runtime::spawn_blocking(move || conversations::list(&provider, &cwd)).await.unwrap_or_default()
}

/// Recover a missing original ID before resume; ambiguous matches remain unlinked.
#[tauri::command]
async fn recover_codex_session(cwd: String, created_ms: u64, exclude: Vec<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        codex::recover_session(&codex::sessions_root()?, &cwd, created_ms, &exclude)
    }).await.ok().flatten()
}

/// ID Codex konverzácie, ktorá vznikla v `cwd` po `since_ms` a nepatrí inej relácii.
#[tauri::command]
async fn find_codex_session(cwd: String, since_ms: u64, exclude: Vec<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = codex::sessions_root()?;
        codex::find_session(&root, &cwd, since_ms, &exclude)
    })
    .await
    .ok()
    .flatten()
}

#[cfg(all(feature = "desktop-smoke", not(debug_assertions)))]
compile_error!("desktop-smoke automation is restricted to debug builds");

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    webkit_nvidia::configure();
    if let Err(e) = job::kill_children_on_exit() {
        eprintln!("Orphan guard is off, terminals may outlive a crash: {e}");
    }
    let builder = tauri::Builder::default()
        // Must run before other plugins and before hooks or state are opened.
        // The bundle identifier keeps development and production independent.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                if window.is_minimized().unwrap_or(false) {
                    let _ = window.unminimize();
                }
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Okno sa otvorí s veľkosťou, polohou a maximalizáciou z minulého behu (aj po odpojení
        // monitora ostane na obrazovke). Viditeľnosť sa neobnovuje, aby okno nikdy neostalo skryté.
        .plugin(tauri_plugin_window_state::Builder::default()
            .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
            .build())
        .on_window_event(file_drop::on_event);
    // Only explicitly opted-in macOS smoke builds embed an automation server.
    // Normal development and shipped binaries never register it.
    #[cfg(all(target_os = "macos", debug_assertions, feature = "desktop-smoke"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    let app = builder
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            // The plugin can fail open without D-Bus on Linux. The file lock
            // also protects the same directory across separate login sessions.
            let lock = instance::DataLock::acquire(&config_dir)?;
            app.resources_table().add(lock);
            let hooks = match hooks::start(app.handle().clone(), &config_dir) {
                Ok(h) => Some(h),
                Err(e) => {
                    eprintln!("Hook server did not start, agent status is unavailable: {e}");
                    None
                }
            };
            let remote = Arc::new(remote::hub::Hub::default());
            app.manage(AppState {
                pty: PtyManager::with_remote(remote.clone()),
                remote,
                remote_server: tokio::sync::Mutex::default(),
                hooks,
                state_file: config_dir.join("state.json"),
                usage: Arc::default(),
                state_write: Mutex::default(),
                editors: Mutex::default(),
            });
            tauri::async_runtime::spawn(retry_tailnet(app.handle().clone()));
            shutdown::install(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            agent_tool_reply,
            git::project_branch,
            git::git_snapshot,
            git::git_changes,
            git::git_diff,
            git::git_worktree_add,
            git::git_worktree_remove,
            app_info,
            updates::check_release,
            load_state,
            save_state,
            list_backups,
            restore_backup,
            shutdown_pending,
            shutdown_ready,
            shutdown_defer,
            pty_spawn,
            pty_output_ack,
            pty_output_cancel,
            pty_write,
            pty_resize,
            pty_kill,
            open_in_editor,
            text_open,
            text_save,
            open_file_default,
            prepare_update,
            reveal_file,
            open_folder,
            project_exists,
            list_editors,
            cli::check_cli,
            cli::codex_no_daemon,
            resolve_file,
            resolve_dir,
            find_codex_session,
            recover_codex_session,
            list_conversations,
            agent_poll,
            agent_retain,
            remote_configure,
            remote_status,
            remote_new_token,
            remote_publish,
            remote_push,
            clipboard::copy_text
        ])
        .build(tauri::generate_context!())
        .expect("Project Desk failed to start");

    app.run(|handle, event| {
        if let RunEvent::ExitRequested { code: None, api, .. } = &event {
            if handle.get_webview_window("main").is_some() {
                api.prevent_exit();
                shutdown::request(handle, shutdown::Reason::Quit);
            }
        }
        // Pri zatvorení okna ukončíme všetky shelly, nech po nás neostanú siroty.
        if let RunEvent::Exit = event {
            handle.state::<AppState>().pty.kill_all();
        }
    });
}


#[cfg(test)]
mod tests {
    fn hook_server(mcp_dir: std::path::PathBuf) -> super::hooks::HookServer {
        super::hooks::HookServer {
            port: 1, token: "t".into(), settings_path: "/h/settings.json".into(), executable: "/app/desk".into(),
            endpoint_path: "/h/endpoint.json".into(), mcp_dir, agent_keys: Default::default(),
        }
    }

    const ID: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn a_claude_agent_without_its_mcp_config_does_not_launch() {
        let root = tempfile::tempdir().unwrap();
        let (name, path) = super::agent_tools_env(&hook_server(root.path().join("mcp")), Some("claude"), ID).unwrap().unwrap();
        assert_eq!(name, super::hooks::MCP_CONFIG_ENV);
        assert!(std::path::Path::new(&path).is_file());
        // A file where the directory should be: the config cannot be written, and no key is issued.
        let blocked = root.path().join("blocked");
        std::fs::write(&blocked, b"").unwrap();
        let h = hook_server(blocked);
        let err = super::agent_tools_env(&h, Some("claude"), ID).unwrap_err();
        assert!(err.starts_with("pty.mcpConfigFailed: "), "{err}");
        assert_eq!(h.agent_keys.key_of(ID), None);
        let h = hook_server(root.path().join("mcp"));
        assert_eq!(super::agent_tools_env(&h, Some("antigravity"), ID), Ok(None));
        assert_eq!(h.agent_keys.key_of(ID), None);
    }

    #[test]
    fn each_agent_launch_gets_its_own_key_in_a_file() {
        let root = tempfile::tempdir().unwrap();
        let h = hook_server(root.path().join("mcp"));
        let (_, path) = super::agent_tools_env(&h, Some("claude"), ID).unwrap().unwrap();
        let config: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let key = h.agent_keys.key_of(ID).unwrap();
        let key_file = config["mcpServers"]["project-desk"]["args"][2].as_str().unwrap().to_owned();
        assert_eq!(std::fs::read_to_string(&key_file).unwrap(), key);
        assert_eq!(h.agent_keys.session(&key).as_deref(), Some(ID));
        // Relaunched as Codex: the override names the key file, which now holds a new key; the old one no longer works.
        let (name, value) = super::agent_tools_env(&h, Some("codex"), ID).unwrap().unwrap();
        assert_eq!(name, super::hooks::CODEX_MCP_ENV);
        let next = h.agent_keys.key_of(ID).unwrap();
        assert_ne!(next, key);
        assert!(value.contains(&format!("'{key_file}'")) && !value.contains(&next), "{value}");
        assert_eq!(std::fs::read_to_string(&key_file).unwrap(), next);
        assert_eq!(h.agent_keys.session(&key), None);
    }

    #[test]
    fn resolve_dir_finds_only_directories() {
        let root = std::env::temp_dir().join(format!("project-desk-dir-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("out")).unwrap();
        std::fs::write(root.join("plain-file"), b"").unwrap();
        let cwd = root.to_string_lossy().into_owned();
        assert!(super::resolve_dir(cwd.clone(), "out".into()).is_some());
        assert!(super::resolve_dir(cwd.clone(), root.join("out").to_string_lossy().into_owned()).is_some());
        assert!(super::resolve_dir(cwd.clone(), "plain-file".into()).is_none());
        assert!(super::resolve_dir(cwd.clone(), "missing".into()).is_none());
        if cfg!(windows) {
            assert!(super::resolve_dir(cwd, r"\host\share".into()).is_none());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
