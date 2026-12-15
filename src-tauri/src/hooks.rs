//! Lokálny HTTP endpoint pre Claude Code hooky. Claude ho volá cez `--settings`
//! súbor, ktorý aplikácia zapíše pri štarte. Prenášame iba typ udalosti,
//! nikdy obsah promptov ani odpovedí.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use sha2::Digest;
use tauri::{AppHandle, Emitter};

pub const TOKEN_ENV: &str = "PROJECT_DESK_HOOK_TOKEN";
pub const SESSION_ENV: &str = "PROJECT_DESK_SESSION_ID";
pub const SETTINGS_ENV: &str = "PROJECT_DESK_HOOK_SETTINGS";
pub const PORT_ENV: &str = "PROJECT_DESK_HOOK_PORT";
/// The folder Desk launched the session in; the Codex relay ignores conversations from elsewhere.
pub const CWD_ENV: &str = "PROJECT_DESK_CWD";
pub const RELAY_ARG: &str = "--project-desk-session-start";
pub const CODEX_RELAY_ARG: &str = "--project-desk-codex-hook";
pub const CODEX_HOOKS_ENV: &str = "PROJECT_DESK_CODEX_HOOKS";
/// Codex executable from the launch command, probed for its version around the run.
pub const CODEX_PROGRAM_ENV: &str = "PROJECT_DESK_CODEX";
/// Per-session Claude `--mcp-config` file and Codex `-c` override for agent messaging.
pub const MCP_CONFIG_ENV: &str = "PROJECT_DESK_MCP_CONFIG";
pub const CODEX_MCP_ENV: &str = "PROJECT_DESK_CODEX_MCP";

pub const EVENTS: [&str; 9] = ["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Notification", "Stop", "StopFailure", "SessionEnd"];
const MAX_BODY: u64 = 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub provider: String,
    pub tool_name: Option<String>,
    pub fully_idle: Option<bool>,
    pub desk_session_id: String,
    pub agent_session_id: Option<String>,
    pub event: String,
    pub notification_type: Option<String>,
    pub source: Option<String>,
}

pub struct HookServer {
    pub port: u16,
    pub token: String,
    pub settings_path: PathBuf,
    pub executable: PathBuf,
    /// `{port, token}` for helpers started outside the session environment.
    pub endpoint_path: PathBuf,
    /// Per-session Claude MCP config files (`<hook dir>/mcp`), written only for agent sessions.
    pub mcp_dir: PathBuf,
    /// The key of each agent session's current launch, the only identity `/agent` accepts.
    pub agent_keys: Arc<AgentKeys>,
}

/// Header carrying an agent session's own key to `/agent`.
pub const AGENT_KEY_HEADER: &str = "X-Project-Desk-Agent";

/// Keys of agent sessions, one per launch. Every terminal has the hook token and agents learn each
/// other's session ids from list_sessions, so neither may identify the caller of an agent tool: only
/// the key Desk gave that session's MCP server when it launched the agent. `/agent` still requires the
/// hook token too, which other OS users cannot read; the key lives in a private file, not in process
/// arguments (on Unix every user can read those).
#[derive(Default)]
pub struct AgentKeys(Mutex<HashMap<String, String>>);

impl AgentKeys {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<String, String>> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Makes `key` the session's identity, replacing the key of its previous launch.
    pub fn insert(&self, session: &str, key: String) {
        self.map().insert(session.to_owned(), key);
    }

    pub fn revoke(&self, session: &str) {
        self.map().remove(session);
    }

    /// The session holding this key; each key is compared in constant time.
    pub fn session(&self, key: &str) -> Option<String> {
        self.map().iter().find(|(_, k)| crate::remote::protocol::tokens_equal(k, key)).map(|(s, _)| s.clone())
    }

    #[cfg(test)]
    pub fn key_of(&self, session: &str) -> Option<String> {
        self.map().get(session).cloned()
    }
}

/// A random key for one launch of an agent session (32 hex digits).
pub fn new_agent_key() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Name of Project Desk's own MCP server in the agent's configuration.
pub const MCP_SERVER: &str = "project-desk";
/// Codex asks before every MCP tool call unless the server pre-approves them (verified on codex-cli 0.174.0).
const CODEX_APPROVAL: &str = "default_tools_approval_mode='approve'";

/// An agent's tool call, answered by the frontend through `agent_tool_reply`.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolRequest {
    pub request_id: String,
    pub from: String,
    pub tool: String,
    pub args: Value,
}

static PENDING: LazyLock<Mutex<HashMap<String, mpsc::Sender<Value>>>> = LazyLock::new(Default::default);

fn pending() -> std::sync::MutexGuard<'static, HashMap<String, mpsc::Sender<Value>>> {
    PENDING.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn agent_tool(app: &AppHandle, from: String, body: &str) -> Value {
    let v: Value = serde_json::from_str(body).unwrap_or_default();
    let Some(tool) = v["tool"].as_str().filter(|t| known_agent_tool(t)) else {
        return json!({"ok": false, "text": "Unknown tool."});
    };
    let request_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    pending().insert(request_id.clone(), tx);
    let request = AgentToolRequest { request_id: request_id.clone(), from, tool: tool.to_owned(), args: v["args"].clone() };
    let _ = app.emit("agent-tool", request);
    let out = rx.recv_timeout(Duration::from_secs(10))
        .unwrap_or_else(|_| json!({"ok": false, "text": "Project Desk did not answer."}));
    pending().remove(&request_id);
    out
}

pub fn agent_tool_reply(request_id: &str, result: Value) {
    if let Some(tx) = pending().remove(request_id) { let _ = tx.send(result); }
}

/// Tools the agent-facing MCP server may forward to the frontend.
fn known_agent_tool(name: &str) -> bool {
    matches!(name, "list_sessions" | "send_message" | "read_messages" | "instructions")
}

/// Empties the per-session MCP config directory (stale files of sessions from a previous run).
pub fn reset_mcp_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    std::fs::create_dir_all(dir)
}

/// A session's file in the MCP directory; `None` for anything but a UUID, so the id never acts as a path.
fn mcp_file(dir: &Path, session: &str, extension: &str) -> Option<PathBuf> {
    uuid::Uuid::parse_str(session).ok().map(|_| dir.join(format!("{session}.{extension}")))
}

/// Writes this launch's key to a file only the user can read (`<mcp dir>/<session>.key`). The MCP
/// server gets the file's path in its arguments, never the key itself.
pub fn write_agent_key(dir: &Path, session: &str, key: &str) -> Result<PathBuf, String> {
    let path = mcp_file(dir, session, "key").ok_or("invalid session id")?;
    if !crate::agent_mcp::valid_key(key) { return Err("invalid agent key".into()); }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::fsutil::atomic_write(&path, key.as_bytes(), true).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Writes the Claude `--mcp-config` file starting Desk's own MCP mode for one session with its key file.
pub fn write_mcp_config(dir: &Path, executable: &Path, endpoint: &Path, session: &str, key_file: &Path) -> Result<PathBuf, String> {
    let path = mcp_file(dir, session, "json").ok_or("invalid session id")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let body = json!({"mcpServers": {MCP_SERVER: {"type": "stdio", "command": executable,
        "args": [crate::agent_mcp::ARG, endpoint, key_file]}}}).to_string();
    crate::fsutil::atomic_write(&path, body.as_bytes(), true).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Removes a session's MCP config and key file; a missing file or non-UUID id is ignored.
pub fn remove_mcp_config(dir: &Path, session: &str) {
    for extension in ["json", "key"] {
        if let Some(path) = mcp_file(dir, session, extension) { let _ = std::fs::remove_file(path); }
    }
}

/// Codex's `-c` override can only carry paths without `'` (TOML literal strings).
pub fn codex_mcp_supported(executable: &Path, endpoint: &Path) -> bool {
    !executable.to_string_lossy().contains('\'') && !endpoint.to_string_lossy().contains('\'')
}

/// Codex `-c` override adding the same server with the session's key file. TOML literal strings, like
/// the hook override, survive Windows PowerShell 5.1; paths containing `'` are not supported.
pub fn mcp_codex_override(executable: &Path, endpoint: &Path, key_file: &Path) -> Option<String> {
    let key_file = key_file.to_string_lossy();
    if !codex_mcp_supported(executable, endpoint) || key_file.contains('\'') { return None; }
    let (exe, endpoint) = (executable.to_string_lossy(), endpoint.to_string_lossy());
    Some(format!("mcp_servers.{MCP_SERVER}={{command='{exe}',args=['{}','{endpoint}','{key_file}'],{CODEX_APPROVAL}}}", crate::agent_mcp::ARG))
}

enum Route { Agent(String), Hook, Forbidden }

/// `agent` is the session whose key the request carried, the only identity `/agent` accepts: the
/// hook token is required as well but proves nothing about which agent is calling.
fn route(hook_authorized: bool, url: &str, post: bool, agent: Option<String>) -> Route {
    if url == "/agent" {
        return match agent { Some(session) if post && hook_authorized => Route::Agent(session), _ => Route::Forbidden };
    }
    if hook_authorized { Route::Hook } else { Route::Forbidden }
}

/// Z tela hooku vytiahne len to, čo potrebujeme na stav relácie.
pub fn parse_event(desk_session_id: &str, body: &str) -> Option<AgentEvent> {
    let v: Value = serde_json::from_str(body).ok()?;
    let event = v.get("hook_event_name")?.as_str()?.to_owned();
    let str_field = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    let provider = v.get("provider").and_then(Value::as_str).unwrap_or("claude");
    if !matches!(provider, "claude" | "antigravity" | "codex") { return None; }
    Some(AgentEvent {
        provider: provider.to_owned(),
        tool_name: str_field("tool_name"),
        fully_idle: v.get("fully_idle").and_then(Value::as_bool),
        desk_session_id: desk_session_id.to_owned(),
        agent_session_id: str_field("session_id"),
        event,
        notification_type: str_field("notification_type"),
        source: str_field("source"),
    })
}

pub fn settings_json(port: u16, executable: &Path) -> Value {
    let handler = json!({
        "type": "http",
        "url": format!("http://127.0.0.1:{port}/hook"),
        "timeout": 2,
        "headers": {
            "X-Project-Desk-Token": format!("${TOKEN_ENV}"),
            "X-Project-Desk-Session": format!("${SESSION_ENV}")
        },
        "allowedEnvVars": [TOKEN_ENV, SESSION_ENV]
    });
    let mut hooks = serde_json::Map::new();
    for e in EVENTS {
        // SessionStart does not support HTTP hooks. Exec form bypasses shell
        // parsing, including spaces and metacharacters in the executable path.
        let h = if e == "SessionStart" {
            json!({"type": "command", "command": executable, "args": [RELAY_ARG], "timeout": 2})
        } else { handler.clone() };
        hooks.insert(e.to_owned(), json!([{ "hooks": [h] }]));
    }
    json!({ "hooks": hooks })
}

const CODEX_MATCHER: &str = "startup|resume|clear";
const CODEX_TIMEOUT: u64 = 5;
/// Codex keys hooks from `-c` by this synthetic source path (`hooks::hook_key` in Codex).
const CODEX_SESSION_FLAGS_KEY: &str = "/<session-flags>/config.toml:session_start:0:0";

/// Codex config override (`codex -c <value>`) adding one SessionStart hook for this launch
/// only, so Desk learns the conversation ID, including after `/resume` and `/clear`, from
/// its own Codex process. The user's config.toml stays untouched. Codex runs hooks only
/// with a trusted hash, which is a SHA-256 of its normalized hook declaration; if a future
/// Codex hashes differently, the hook is skipped and session-file discovery still applies.
#[allow(clippy::join_absolute_paths)] // Root-relative Windows join intentionally preserves only the volume.
pub fn codex_hooks_override(executable: &Path, cwd: &Path) -> String {
    // Codex resolves /<session-flags>/config.toml against the launch drive on Windows.
    // Build this per launch: the app and project can live on different volumes.
    let key = if cfg!(windows) {
        format!("{}:session_start:0:0", cwd.join(r"\<session-flags>\config.toml").display())
    } else { CODEX_SESSION_FLAGS_KEY.to_owned() };
    codex_hooks_for_platform(executable, cfg!(windows), &key)
}

fn codex_hooks_for_platform(executable: &Path, windows: bool, key: &str) -> String {
    // Codex runs command hooks through `$SHELL -lc`; quote the path for POSIX shells.
    let path = executable.to_string_lossy().replace('\'', "'\\''");
    let command = if windows {
        use base64::Engine;
        // Encode a PowerShell literal, not user input in a command line. This also
        // works when Codex dispatches the hook through cmd.exe. No double quotes
        // in the TOML override: Windows PowerShell 5.1 would strip them on launch.
        let path = executable.to_string_lossy().replace('\'', "''");
        let script = format!("& '{path}' {CODEX_RELAY_ARG}");
        let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        format!("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
            base64::engine::general_purpose::STANDARD.encode(bytes))
    } else { format!("'{path}' {CODEX_RELAY_ARG}") };
    // JSON strings are valid TOML basic strings.
    let quoted = serde_json::to_string(&command).unwrap_or_default();
    // Keys sorted like serde_json's default map, matching Codex's `version_for_toml`.
    let identity = format!(
        r#"{{"event_name":"session_start","hooks":[{{"async":false,"command":{quoted},"timeout":{CODEX_TIMEOUT},"type":"command"}}],"matcher":"{CODEX_MATCHER}"}}"#
    );
    let hash: String = sha2::Sha256::digest(identity.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    if windows {
        return format!(
            "hooks={{SessionStart=[{{matcher='{CODEX_MATCHER}',hooks=[{{type='command',command='{command}',timeout={CODEX_TIMEOUT}}}]}}],state={{'{key}'={{trusted_hash='sha256:{hash}'}}}}}}"
        );
    }
    format!(
        r#"hooks={{SessionStart=[{{matcher="{CODEX_MATCHER}",hooks=[{{type="command",command={quoted},timeout={CODEX_TIMEOUT}}}]}}],state={{"{CODEX_SESSION_FLAGS_KEY}"={{trusted_hash="sha256:{hash}"}}}}}}"#
    )
}

fn header<'a>(req: &'a tiny_http::Request, name: &'static str) -> Option<&'a str> {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

pub fn start(app: AppHandle, dir: &Path) -> Result<HookServer, String> {
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("unknown hook server port")?;
    let token = uuid::Uuid::new_v4().simple().to_string();

    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let settings_path = dir.join("claude-hooks.json");
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(&settings_json(port, &executable)).map_err(|e| e.to_string())?;
    crate::fsutil::atomic_write(&settings_path, body.as_bytes(), false).map_err(|e| e.to_string())?;

    // Surviving workers read fresh credentials per event; never persist a static token.
    let endpoint = dir.join("background-endpoint.json");
    let body = json!({"port": port, "token": token}).to_string();
    crate::fsutil::atomic_write(&endpoint, body.as_bytes(), true).map_err(|e| e.to_string())?;

    let mcp_dir = dir.join("mcp");
    if let Err(e) = reset_mcp_dir(&mcp_dir) { eprintln!("MCP config directory was not reset: {e}"); }

    let expected = token.clone();
    let agent_keys = Arc::new(AgentKeys::default());
    let keys = Arc::clone(&agent_keys);
    thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let authorized = header(&req, "X-Project-Desk-Token")
                .is_some_and(|t| crate::remote::protocol::tokens_equal(t, &expected));
            let session = header(&req, "X-Project-Desk-Session").map(str::to_owned);
            let agent = if req.url() == "/agent" { header(&req, AGENT_KEY_HEADER).and_then(|k| keys.session(k)) } else { None };
            let post = *req.method() == tiny_http::Method::Post;
            let routed = route(authorized, req.url(), post, agent);
            if matches!(routed, Route::Forbidden) {
                let _ = req.respond(tiny_http::Response::empty(403));
                continue;
            }
            if let Route::Agent(from) = routed {
                let mut body = String::new();
                let _ = req.as_reader().take(MAX_BODY).read_to_string(&mut body);
                let app = app.clone();
                // Waits for the frontend; never block status hooks behind it.
                thread::spawn(move || {
                    let out = agent_tool(&app, from, &body).to_string();
                    let _ = req.respond(tiny_http::Response::from_string(out));
                });
                continue;
            }
            if req.url() != "/hook" || !post {
                let _ = req.respond(tiny_http::Response::empty(403));
                continue;
            }
            let mut body = String::new();
            let _ = req.as_reader().take(MAX_BODY).read_to_string(&mut body);
            if let Some(event) = session.and_then(|s| parse_event(&s, &body)) {
                let _ = app.emit("agent-event", event);
            }
            let _ = req.respond(tiny_http::Response::from_string("{}"));
        }
    });

    Ok(HookServer { token, settings_path, port, executable, endpoint_path: endpoint, mcp_dir, agent_keys })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_notification_without_message_text() {
        let body = r#"{"session_id":"abc","hook_event_name":"Notification","message":"tajné","notification_type":"permission_prompt"}"#;
        let e = parse_event("desk-1", body).unwrap();
        assert_eq!(e.event, "Notification");
        assert_eq!(e.agent_session_id.as_deref(), Some("abc"));
        assert_eq!(e.notification_type.as_deref(), Some("permission_prompt"));
        assert!(!serde_json::to_string(&e).unwrap().contains("tajné"));
    }

    #[test]
    fn codex_override_trusts_exactly_its_own_hook() {
        // Codex 0.164 `app-server` hooks/list reports this override as trusted.
        let value = codex_hooks_for_platform(Path::new("/Apps/Project Desk.app/it's/desk"), false, CODEX_SESSION_FLAGS_KEY);
        let command = r#""'/Apps/Project Desk.app/it'\\''s/desk' --project-desk-codex-hook""#;
        assert!(value.contains(&format!("command={command}")), "{value}");
        assert!(value.starts_with(r#"hooks={SessionStart=[{matcher="startup|resume|clear",hooks=[{type="command","#));
        assert!(value.contains(r#"state={"/<session-flags>/config.toml:session_start:0:0"={trusted_hash="sha256:"#));
        assert!(value.ends_with(r#"trusted_hash="sha256:c55fe235b62370a5a892596324c97fef0597a09de181048e922fe625841ecb8a"}}}"#), "{value}");
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_event("x", "nie json").is_none());
        assert!(parse_event("x", "{}").is_none());
    }

    #[test]
    fn settings_cover_all_events_and_use_env_headers() {
        let s = settings_json(4242, Path::new("/test path/desk"));
        for e in EVENTS {
            assert!(s["hooks"][e].is_array(), "chýba {e}");
        }
        let h = &s["hooks"]["Stop"][0]["hooks"][0];
        assert_eq!(h["url"], "http://127.0.0.1:4242/hook");
        assert_eq!(h["headers"]["X-Project-Desk-Token"], "$PROJECT_DESK_HOOK_TOKEN");
        let start = &s["hooks"]["SessionStart"][0]["hooks"][0];
        assert_eq!(start["type"], "command");
        assert_eq!(start["command"], "/test path/desk");
        assert_eq!(start["args"], json!([RELAY_ARG]));
    }

    const S: &str = "11111111-1111-4111-8111-111111111111";
    const K: &str = "0123456789abcdef0123456789abcdef";

    #[cfg(unix)]
    fn assert_private(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    #[cfg(not(unix))]
    fn assert_private(_: &Path) {}

    #[test]
    fn the_key_stays_in_a_private_file_and_out_of_the_mcp_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let key_file = write_agent_key(dir.path(), S, K).unwrap();
        assert_eq!(std::fs::read_to_string(&key_file).unwrap(), K);
        assert_private(&key_file);
        let path = write_mcp_config(dir.path(), Path::new("/app/desk"), Path::new("/h/endpoint.json"), S, &key_file).unwrap();
        let v: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["project-desk"]["args"], json!([crate::agent_mcp::ARG, "/h/endpoint.json", key_file]));
        assert!(!v.to_string().contains(K));
        assert_private(&path);
        assert!(write_agent_key(dir.path(), "../x", K).is_err());
        assert!(write_agent_key(dir.path(), S, "not-a-key").is_err());
        assert!(write_mcp_config(dir.path(), Path::new("/a"), Path::new("/e"), "../x", &key_file).is_err());
        remove_mcp_config(dir.path(), "../x");
        remove_mcp_config(dir.path(), S);
        assert!(!path.exists() && !key_file.exists());
    }

    #[test]
    fn agent_keys_belong_to_one_launch() {
        let keys = AgentKeys::default();
        let first = new_agent_key();
        assert!(crate::agent_mcp::valid_key(&first));
        assert_ne!(first, new_agent_key());
        keys.insert(S, first.clone());
        assert_eq!(keys.session(&first).as_deref(), Some(S));
        // The next launch of the session replaces its key: the old one stops working.
        let second = new_agent_key();
        keys.insert(S, second.clone());
        assert_eq!(keys.session(&first), None);
        assert_eq!(keys.session(&second).as_deref(), Some(S));
        keys.revoke(S);
        assert_eq!(keys.session(&second), None);
        assert_eq!(keys.session(""), None);
    }

    #[test]
    fn reset_mcp_dir_removes_stale_configs_and_allows_new_ones() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("mcp");
        std::fs::create_dir_all(&dir).unwrap();
        let stale = dir.join(format!("{S}.json"));
        std::fs::write(&stale, "{}").unwrap();
        reset_mcp_dir(&dir).unwrap();
        assert!(!stale.exists());
        assert!(dir.is_dir());
        let path = write_mcp_config(&dir, Path::new("/app/desk"), Path::new("/h/e.json"), S, Path::new("/h/mcp/k.key")).unwrap();
        assert!(path.exists());
        // A missing directory is created too.
        reset_mcp_dir(&root.path().join("other")).unwrap();
        assert!(root.path().join("other").is_dir());
    }

    #[test]
    fn codex_override_uses_literal_strings_and_rejects_quotes() {
        let key_file = Path::new("C:/h/mcp/s.key");
        let o = mcp_codex_override(Path::new("C:/app/desk.exe"), Path::new("C:/h/e.json"), key_file).unwrap();
        assert_eq!(o, "mcp_servers.project-desk={command='C:/app/desk.exe',args=['--project-desk-mcp','C:/h/e.json','C:/h/mcp/s.key'],default_tools_approval_mode='approve'}");
        assert!(mcp_codex_override(Path::new("C:/it's/desk.exe"), Path::new("C:/h/e.json"), key_file).is_none());
        assert!(mcp_codex_override(Path::new("C:/a.exe"), Path::new("C:/h/e.json"), Path::new("C:/it's/s.key")).is_none());
        assert!(!codex_mcp_supported(Path::new("C:/it's/desk.exe"), Path::new("C:/h/e.json")));
        assert!(codex_mcp_supported(Path::new("C:/a.exe"), Path::new("C:/h/e.json")));
    }

    #[test]
    fn agent_route_needs_the_hook_token_and_the_session_key() {
        let keys = AgentKeys::default();
        let key = new_agent_key();
        keys.insert(S, key.clone());
        assert!(matches!(route(true, "/agent", true, keys.session(&key)), Route::Agent(s) if s == S));
        // The key alone is not enough: other OS users could see it if it ever reached process arguments.
        assert!(matches!(route(false, "/agent", true, keys.session(&key)), Route::Forbidden));
        // The hook token every terminal has proves no identity: without the session's key /agent refuses.
        assert!(matches!(route(true, "/agent", true, None), Route::Forbidden));
        assert!(matches!(route(true, "/agent", true, keys.session(&new_agent_key())), Route::Forbidden));
        assert!(matches!(route(true, "/agent", false, keys.session(&key)), Route::Forbidden));
        assert!(matches!(route(true, "/hook", true, None), Route::Hook));
        assert!(matches!(route(false, "/hook", true, None), Route::Forbidden));
        assert!(known_agent_tool("instructions") && !known_agent_tool("rm"));
    }
}
