//! A quiet, metadata-only SessionStart relay. Runs before Tauri initialization.
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;
use serde_json::{json, Value};
use crate::hooks;

fn payload(input: &str) -> Option<String> {
    let v: Value = serde_json::from_str(input).ok()?;
    if v["hook_event_name"] != "SessionStart" { return None; }
    let id = v["session_id"].as_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    let mut out = json!({"hook_event_name": "SessionStart", "session_id": id});
    // Only Claude's known start sources; a resumed conversation must reopen with --resume.
    if let Some(source) = v["source"].as_str().filter(|s| matches!(*s, "startup" | "resume" | "clear" | "compact")) {
        out["source"] = json!(source);
    }
    Some(out.to_string())
}

/// Codex SessionStart: forward only the conversation ID and its source, never the prompt context.
/// `project`: the folder Desk launched Codex in (`hooks::CWD_ENV`).
fn codex_payload(input: &str, project: Option<&str>) -> Option<String> {
    let v: Value = serde_json::from_str(input).ok()?;
    if v["hook_event_name"] != "SessionStart" { return None; }
    // Codex also starts unsaved helper threads in the same process (they inherit the `-c`
    // hook). They have no transcript and must not take over the conversation ID.
    if v.get("transcript_path").is_some_and(Value::is_null) { return None; }
    // A task handed to another saved conversation (`send_message_to_thread`) resumes it in the
    // same process, in that conversation's folder; the terminal stays on this one.
    if let (Some(project), Some(cwd)) = (project, v["cwd"].as_str()) {
        if !inside(cwd, project) { return None; }
    }
    let id = v["session_id"].as_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    let mut out = json!({"hook_event_name": "SessionStart", "session_id": id, "provider": "codex"});
    if let Some(source) = v["source"].as_str().filter(|s| matches!(*s, "startup" | "resume" | "clear" | "compact" | "fork")) {
        out["source"] = json!(source);
    }
    Some(out.to_string())
}

/// `path` is `folder` or inside it; on Windows and macOS without regard to case.
fn inside(path: &str, folder: &str) -> bool {
    let norm = |p: &str| {
        let p = p.replace('\\', "/");
        let p = p.trim_end_matches('/');
        if cfg!(any(windows, target_os = "macos")) { p.to_lowercase() } else { p.to_owned() }
    };
    let (path, folder) = (norm(path), norm(folder));
    path == folder || path.strip_prefix(&folder).is_some_and(|rest| rest.starts_with('/'))
}

fn background_payload(input: &str) -> Option<String> {
    let v: Value = serde_json::from_str(input).ok()?;
    uuid::Uuid::parse_str(v["session_id"].as_str()?).ok()?;
    if !hooks::EVENTS.contains(&v["hook_event_name"].as_str()?) { return None; }
    let mut out = serde_json::Map::new();
    for key in ["session_id", "hook_event_name", "tool_name", "notification_type"] {
        if let Some(value) = v[key].as_str() { out.insert(key.into(), json!(value)); }
    }
    if let Some(value) = v["fully_idle"].as_bool() { out.insert("fully_idle".into(), json!(value)); }
    Some(Value::Object(out).to_string())
}

fn relay(arg: &str) -> Option<()> {
    let background = arg == crate::background::RELAY;
    let (port, token, session) = if background {
        let endpoint = std::env::args_os().nth(2)?;
        let v: Value = serde_json::from_slice(&std::fs::read(endpoint).ok()?).ok()?;
        (u16::try_from(v["port"].as_u64()?).ok()?, v["token"].as_str()?.to_owned(), std::env::args().nth(3)?)
    } else {
        (std::env::var(hooks::PORT_ENV).ok()?.parse().ok()?,
         std::env::var(hooks::TOKEN_ENV).ok()?, std::env::var(hooks::SESSION_ENV).ok()?)
    };
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
    uuid::Uuid::parse_str(&session).ok()?;
    let mut input = String::new();
    std::io::stdin().take(1_048_577).read_to_string(&mut input).ok()?;
    if input.len() > 1_048_576 { return None; }
    let body = match arg {
        _ if background => background_payload(&input)?,
        hooks::CODEX_RELAY_ARG => codex_payload(&input, std::env::var(hooks::CWD_ENV).ok().as_deref())?,
        _ => payload(&input)?,
    };
    let timeout = Duration::from_secs(1);
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    write!(stream, "POST /hook HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Project-Desk-Token: {token}\r\nX-Project-Desk-Session: {session}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).ok()?;
    Some(())
}

/// Fail quietly: tracking must never block the agent or print context to stdout.
pub fn run_if_requested() -> bool {
    let arg = std::env::args().nth(1).unwrap_or_default();
    if arg != hooks::RELAY_ARG && arg != hooks::CODEX_RELAY_ARG && arg != crate::background::RELAY { return false; }
    let _ = relay(&arg);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn background_payload_keeps_only_status_metadata() {
        let input = json!({"session_id": "11111111-1111-4111-8111-111111111111",
            "hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_input": {"command": "secret"},
            "tool_response": "private", "transcript_path": "private"});
        let out = background_payload(&input.to_string()).unwrap();
        assert!(!out.contains("secret")); assert!(!out.contains("private"));
        assert!(out.contains("Bash"));
        assert!(background_payload(r#"{"session_id":"bad","hook_event_name":"Stop"}"#).is_none());
        assert!(background_payload("{}").is_none());
    }
    #[test]
    fn forwards_only_valid_start_metadata() {
        let id = "11111111-1111-4111-8111-111111111111";
        let input = json!({"hook_event_name":"SessionStart", "session_id":id,
            "prompt":"secret", "transcript_path":"private", "cwd":"private"});
        let out: Value = serde_json::from_str(&payload(&input.to_string()).unwrap()).unwrap();
        assert_eq!(out, json!({"hook_event_name":"SessionStart", "session_id":id}));
        let resumed = json!({"hook_event_name":"SessionStart", "session_id":id, "source":"resume"});
        let out: Value = serde_json::from_str(&payload(&resumed.to_string()).unwrap()).unwrap();
        assert_eq!(out["source"], "resume");
        let odd = json!({"hook_event_name":"SessionStart", "session_id":id, "source":"private"});
        assert!(!payload(&odd.to_string()).unwrap().contains("private"));
        assert!(payload("{}").is_none());
        assert!(payload("bad json").is_none());
        assert!(payload(&json!({"hook_event_name":"Stop", "session_id":id}).to_string()).is_none());
        assert!(payload(r#"{"hook_event_name":"SessionStart","session_id":"invalid"}"#).is_none());
    }
    #[test]
    fn codex_forwards_only_start_id_and_source() {
        let id = "01a17834-af49-7481-89d7-11fbccfcb6bc";
        let input = json!({"hook_event_name":"SessionStart", "session_id":id, "source":"resume",
            "cwd":"private", "transcript_path":"private", "model":"private", "permission_mode":"default"});
        let out: Value = serde_json::from_str(&codex_payload(&input.to_string(), None).unwrap()).unwrap();
        assert_eq!(out, json!({"hook_event_name":"SessionStart", "session_id":id, "source":"resume", "provider":"codex"}));
        assert!(codex_payload(&json!({"hook_event_name":"Stop", "session_id":id}).to_string(), None).is_none());
        assert!(codex_payload(r#"{"hook_event_name":"SessionStart","session_id":"bad"}"#, None).is_none());
        let helper = json!({"hook_event_name":"SessionStart", "session_id":id, "source":"startup", "transcript_path":null});
        assert!(codex_payload(&helper.to_string(), None).is_none(), "an unsaved helper thread is not the conversation");
    }

    #[test]
    fn codex_ignores_a_thread_from_another_folder() {
        // Codex can hand a task to another saved conversation (`send_message_to_thread`); it resumes
        // in the same process and starts with its own folder, but the terminal stays on this one.
        let id = "01a165d4-170c-7bd0-b97c-bcf0870d54a2";
        let start = |cwd: &str| json!({"hook_event_name":"SessionStart", "session_id":id, "source":"resume", "cwd":cwd, "transcript_path":"t"}).to_string();
        let (project, other, inside) = if cfg!(windows) {
            (r"C:\Users\a\Projects\ai-redakce-vsk", r"C:\Users\a\effistream-web", r"c:\users\a\projects\AI-REDAKCE-VSK\sub\")
        } else {
            ("/home/a/ai-redakce-vsk", "/home/a/effistream-web", "/home/a/ai-redakce-vsk/sub/")
        };
        assert!(codex_payload(&start(other), Some(project)).is_none(), "another project's conversation");
        assert!(codex_payload(&start(&format!("{project}-old")), Some(project)).is_none(), "a sibling folder with the same prefix");
        assert!(codex_payload(&start(project), Some(project)).is_some());
        assert!(codex_payload(&start(inside), Some(project)).is_some(), "a subfolder, other case and separators on Windows");
        assert!(codex_payload(&start(other), None).is_some(), "without the launch folder nothing is filtered");
        let no_cwd = json!({"hook_event_name":"SessionStart", "session_id":id, "source":"resume"}).to_string();
        assert!(codex_payload(&no_cwd, Some(project)).is_some(), "a Codex that sends no folder");
    }

    #[test]
    fn background_forwards_failure_and_permission_metadata_only() {
        for event in ["PermissionRequest", "PostToolUseFailure", "StopFailure"] {
            let input = json!({"hook_event_name":event,
                "session_id":"11111111-1111-4111-8111-111111111111",
                "tool_name":"Bash", "tool_input":{"command":"private"},
                "error_details":"private", "last_assistant_message":"private"});
            let output = background_payload(&input.to_string()).unwrap();
            assert!(!output.contains("private"));
            let output: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(output["hook_event_name"], event);
            assert_eq!(output["tool_name"], "Bash");
        }
    }
}
