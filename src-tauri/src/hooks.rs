//! Lokálny HTTP endpoint pre Claude Code hooky. Claude ho volá cez `--settings`
//! súbor, ktorý aplikácia zapíše pri štarte. Prenášame iba typ udalosti,
//! nikdy obsah promptov ani odpovedí.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, LazyLock, Mutex};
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
pub const RELAY_ARG: &str = "--project-desk-session-start";
pub const CODEX_RELAY_ARG: &str = "--project-desk-codex-hook";
pub const CODEX_HOOKS_ENV: &str = "PROJECT_DESK_CODEX_HOOKS";
/// Codex executable from the launch command, probed for its version around the run.
pub const CODEX_PROGRAM_ENV: &str = "PROJECT_DESK_CODEX";
/// SPIKE: per-session Claude `--mcp-config` file and Codex `-c` override for agent messaging.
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
}

/// SPIKE: an agent's tool call, answered by the frontend through `agent_tool_reply`.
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
    let Some(tool) = v["tool"].as_str().filter(|t| matches!(*t, "list_sessions" | "send_message" | "read_messages")) else {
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

/// SPIKE: Claude `--mcp-config` content starting Desk's own MCP mode for one session.
pub fn mcp_claude_config(executable: &Path, endpoint: &Path, session: &str) -> Value {
    json!({"mcpServers": {"desk": {"type": "stdio", "command": executable,
        "args": [crate::agent_mcp::ARG, endpoint, session]}}})
}

/// SPIKE: Codex `-c` override adding the same server. TOML literal strings, like the hook
/// override, survive Windows PowerShell 5.1; paths containing `'` are not supported.
pub fn mcp_codex_override(executable: &Path, endpoint: &Path, session: &str) -> Option<String> {
    let (exe, endpoint) = (executable.to_string_lossy(), endpoint.to_string_lossy());
    if exe.contains('\'') || endpoint.contains('\'') || uuid::Uuid::parse_str(session).is_err() { return None; }
    Some(format!("mcp_servers.desk={{command='{exe}',args=['{}','{endpoint}','{session}']}}", crate::agent_mcp::ARG))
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

    let expected = token.clone();
    thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let authorized = header(&req, "X-Project-Desk-Token")
                .is_some_and(|t| crate::remote::protocol::tokens_equal(t, &expected));
            let session = header(&req, "X-Project-Desk-Session").map(str::to_owned);
            if authorized && req.url() == "/agent" && *req.method() == tiny_http::Method::Post {
                let Some(from) = session.filter(|s| uuid::Uuid::parse_str(s).is_ok()) else {
                    let _ = req.respond(tiny_http::Response::empty(400));
                    continue;
                };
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
            if !authorized || req.url() != "/hook" || *req.method() != tiny_http::Method::Post {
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

    Ok(HookServer { token, settings_path, port, executable, endpoint_path: endpoint })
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
}
