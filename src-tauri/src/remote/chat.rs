//! Chat pre mobil: správy zo session súboru Claude alebo Codexu.
//!
//! Jediné miesto, ktoré číta text konverzácie (výnimka v CLAUDE.md): len na žiadosť spárovaného
//! mobilu, nič neukladá a výsledok ide iba jeho WebSocketu.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Pri otvorení chatu ide mobilu najviac toľko posledných položiek.
pub const RESET_ITEMS: usize = 400;
/// Dlhší text položky sa skráti (mobil ho aj tak len číta).
const MAX_TEXT: usize = 32 * 1024;
/// Stručný vstup nástroja.
const MAX_TOOL: usize = 200;
/// Najviac toľko nových bajtov za jedno čítanie; zvyšok príde pri ďalšom.
const READ_BUDGET: u64 = 8 * 1024 * 1024;
/// Pri otvorení chatu sa číta najprv toľko bajtov od konca súboru.
const RESET_TAIL: u64 = 4 * 1024 * 1024;
/// Ak koniec nemá dosť položiek (veľké výstupy nástrojov), číta sa ďalej dozadu po takýchto kusoch…
const BACK_CHUNK: u64 = 4 * 1024 * 1024;
/// …najviac však toľko bajtov pred koncom.
const BACK_BUDGET: u64 = 128 * 1024 * 1024;
/// Chýbajúci súbor (agent ešte nič nenapísal) sa hľadá najviac takto často.
const LOCATE_EVERY: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
}

/// Odkiaľ sa chat číta; desktop ho posiela serveru, mobil ho nevidí.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSource {
    pub provider: Provider,
    pub agent_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChatItem {
    pub role: Role,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Možnosti otázky agenta (AskUserQuestion), na ktorú mobil odpovie ťuknutím.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
}

/// Claude Code ukáže najviac toľko možností a za nimi vlastné („Type something“).
const MAX_OPTIONS: usize = 9;

impl ChatItem {
    fn new(role: Role, text: &str) -> Self {
        ChatItem { role, text: clip(text, MAX_TEXT), name: None, options: None }
    }

    fn tool(name: &str, input: &str) -> Self {
        ChatItem { role: Role::Tool, text: clip(&one_line(input), MAX_TOOL), name: Some(name.to_owned()), options: None }
    }

    /// Otázka s možnosťami. Ťuknutie vie odpovedať len na jednu otázku s jednou voľbou;
    /// viac otázok alebo viac volieb naraz ostáva na terminál.
    fn question(input: &Value) -> Self {
        let questions = input["questions"].as_array().map(Vec::as_slice).unwrap_or_default();
        let text = questions.iter().filter_map(|q| q["question"].as_str()).collect::<Vec<_>>().join("\n");
        let options = match questions {
            [q] if q["multiSelect"].as_bool() != Some(true) => q["options"]
                .as_array()
                .and_then(|o| o.iter().map(|o| o["label"].as_str().map(|l| clip(l, MAX_TOOL))).collect::<Option<Vec<_>>>())
                .filter(|o| !o.is_empty() && o.len() <= MAX_OPTIONS),
            _ => None,
        };
        ChatItem { role: Role::Tool, text: clip(&text, MAX_TEXT), name: Some("AskUserQuestion".into()), options }
    }
}

/// Výsledok čítania: `reset` = mobil zahodí, čo má, a zobrazí `items`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ChatUpdate {
    pub reset: bool,
    pub items: Vec<ChatItem>,
}

/// Inkrementálne čítanie jedného súboru; nič z obsahu si nepamätá.
pub struct ChatReader {
    source: ChatSource,
    path: Option<PathBuf>,
    offset: u64,
    /// Neukončený posledný riadok (agent ho ešte zapisuje).
    partial: Vec<u8>,
    next_locate: Option<Instant>,
    started: bool,
}

impl ChatReader {
    pub fn new(source: ChatSource) -> Self {
        ChatReader { source, path: None, offset: 0, partial: Vec::new(), next_locate: None, started: false }
    }

    pub fn source(&self) -> &ChatSource {
        &self.source
    }

    /// Nové položky; prvé volanie vždy vráti `reset` (aj prázdny, keď súbor ešte nie je).
    pub fn poll(&mut self) -> ChatUpdate {
        let source = self.source.clone();
        self.poll_with(|| locate(&source))
    }

    fn poll_with(&mut self, find: impl FnOnce() -> Option<PathBuf>) -> ChatUpdate {
        let first = !self.started;
        self.started = true;
        if self.path.is_none() {
            let now = Instant::now();
            if self.next_locate.is_some_and(|t| now < t) {
                return ChatUpdate { reset: first, items: Vec::new() };
            }
            self.next_locate = Some(now + LOCATE_EVERY);
            self.path = find();
            if self.path.is_none() {
                return ChatUpdate { reset: first, items: Vec::new() };
            }
            return self.read_all();
        }
        let Some(path) = self.path.clone() else { return ChatUpdate::default() };
        // Chyba čítania veľkosti nie je skrátený súbor: skúsi sa pri ďalšom volaní.
        let Ok(len) = std::fs::metadata(&path).map(|m| m.len()) else { return ChatUpdate { reset: first, items: Vec::new() } };
        if len < self.offset {
            // Súbor sa skrátil alebo prepísal: začneme odznova.
            return self.read_all();
        }
        let mut update = self.read_new(&path, len);
        update.reset = first;
        update
    }

    /// Koniec súboru (najviac `RESET_TAIL`), z neho posledných `RESET_ITEMS` položiek.
    fn read_all(&mut self) -> ChatUpdate {
        self.offset = 0;
        self.partial.clear();
        let Some(path) = self.path.clone() else { return ChatUpdate { reset: true, items: Vec::new() } };
        let Ok(mut file) = File::open(&path) else {
            // Ďalšie volanie súbor nájde a načíta znova ako reset, nie od nuly ako prírastok.
            self.path = None;
            return ChatUpdate { reset: true, items: Vec::new() };
        };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        let start = len.saturating_sub(RESET_TAIL);
        if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
            return ChatUpdate { reset: true, items: Vec::new() };
        }
        self.offset = start;
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        if start > 0 {
            // Prvý riadok je odrezaný uprostred: preskočí sa (a dočíta sa nižšie, ak treba staršie položky).
            let mut skipped = Vec::new();
            match reader.read_until(b'\n', &mut skipped) {
                Ok(n) if skipped.last() == Some(&b'\n') => self.offset += n as u64,
                _ => return ChatUpdate { reset: true, items: Vec::new() },
            }
        }
        let head = self.offset;
        let mut items = VecDeque::new();
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if line.last() != Some(&b'\n') {
                        // Neukončený riadok dočítame pri ďalšom volaní.
                        self.partial = line.clone();
                        self.offset += n as u64;
                        break;
                    }
                    self.offset += n as u64;
                    for item in parse_line(self.source.provider, &line) {
                        if items.len() == RESET_ITEMS {
                            items.pop_front();
                        }
                        items.push_back(item);
                    }
                }
            }
        }
        if items.len() < RESET_ITEMS && head > 0 {
            if let Ok(mut file) = File::open(&path) {
                let older = read_back(&mut file, head, RESET_ITEMS - items.len(), self.source.provider);
                for item in older.into_iter().rev() {
                    items.push_front(item);
                }
            }
        }
        ChatUpdate { reset: true, items: items.into() }
    }

    fn read_new(&mut self, path: &Path, len: u64) -> ChatUpdate {
        if len == self.offset {
            return ChatUpdate::default();
        }
        let Ok(mut file) = File::open(path) else { return ChatUpdate::default() };
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return ChatUpdate::default();
        }
        let mut buf = Vec::new();
        if file.take(READ_BUDGET).read_to_end(&mut buf).is_err() {
            return ChatUpdate::default();
        }
        self.offset += buf.len() as u64;
        let mut data = std::mem::take(&mut self.partial);
        data.extend_from_slice(&buf);
        let mut items = Vec::new();
        let mut rest = data.as_slice();
        while let Some(end) = rest.iter().position(|&b| b == b'\n') {
            items.extend(parse_line(self.source.provider, &rest[..end]));
            rest = &rest[end + 1..];
        }
        self.partial = rest.to_vec();
        ChatUpdate { reset: false, items }
    }
}

/// Najviac `want` posledných položiek z celých riadkov pred `end` (začiatok riadku), v poradí súboru.
/// Číta dozadu po `BACK_CHUNK`, najviac `BACK_BUDGET` bajtov.
fn read_back(file: &mut File, end: u64, want: usize, provider: Provider) -> VecDeque<ChatItem> {
    let floor = end.saturating_sub(BACK_BUDGET);
    let mut out = VecDeque::new();
    let mut end = end;
    // Začiatok neskoršieho kusu po prvý koniec riadku: riadok, ktorý začína v tomto kuse.
    let mut carry = Vec::new();
    while end > floor && out.len() < want {
        let start = end.saturating_sub(BACK_CHUNK).max(floor);
        let mut buf = vec![0; (end - start) as usize];
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf).is_err() {
            break;
        }
        buf.extend_from_slice(&carry);
        let from = if start == 0 {
            0
        } else if let Some(i) = buf.iter().position(|&b| b == b'\n') {
            i + 1
        } else {
            // Celý kus je vnútri jedného dlhého riadku.
            carry = buf;
            end = start;
            continue;
        };
        let mut chunk = Vec::new();
        for line in buf[from..].split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
            chunk.extend(parse_line(provider, line));
        }
        for item in chunk.into_iter().rev() {
            if out.len() == want {
                break;
            }
            out.push_front(item);
        }
        buf.truncate(from);
        carry = buf;
        end = start;
    }
    out
}

fn locate(source: &ChatSource) -> Option<PathBuf> {
    if !crate::usage::valid_id(&source.agent_id) {
        return None;
    }
    match source.provider {
        Provider::Claude => crate::usage::find_claude(&crate::usage::claude_projects()?, &source.agent_id),
        Provider::Codex => crate::usage::find_codex(&crate::codex::sessions_root()?, &source.agent_id),
    }
}

pub fn parse_line(provider: Provider, line: &[u8]) -> Vec<ChatItem> {
    if provider == Provider::Codex && is_codex_output(line) {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_slice::<Value>(line) else { return Vec::new() };
    match provider {
        Provider::Claude => claude_items(&v),
        Provider::Codex => codex_items(&v).into_iter().collect(),
    }
}

/// Výstup nástroja Codexu (často megabajty) chat neukazuje: spozná sa zo začiatku riadku bez parsovania JSON.
fn is_codex_output(line: &[u8]) -> bool {
    let head = &line[..line.len().min(200)];
    [&b"\"payload\":{\"type\":\"custom_tool_call_output\""[..], b"\"payload\":{\"type\":\"function_call_output\""]
        .iter()
        .any(|pat| head.windows(pat.len()).any(|w| w == *pat))
}

fn claude_items(v: &Value) -> Vec<ChatItem> {
    if v["isSidechain"].as_bool() == Some(true) || v["isMeta"].as_bool() == Some(true) {
        return Vec::new();
    }
    let content = &v["message"]["content"];
    match v["type"].as_str() {
        Some("user") => {
            let texts: Vec<&str> = match content {
                Value::String(s) => vec![s.as_str()],
                Value::Array(blocks) => blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect(),
                _ => Vec::new(),
            };
            texts.into_iter().filter_map(claude_user_text).map(|t| ChatItem::new(Role::User, &t)).collect()
        }
        Some("assistant") => content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|b| match b["type"].as_str() {
                Some("text") => b["text"].as_str().filter(|t| !t.trim().is_empty()).map(|t| ChatItem::new(Role::Assistant, t)),
                Some("tool_use") if b["name"] == "AskUserQuestion" => Some(ChatItem::question(&b["input"])),
                Some("tool_use") => Some(ChatItem::tool(b["name"].as_str().unwrap_or("tool"), &tool_summary(&b["input"]))),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Text, ktorý napísal človek; `None` pre systémové vložky Claude Code.
fn claude_user_text(text: &str) -> Option<String> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if t.contains("<command-name>") {
        let name = between(t, "<command-name>", "</command-name>")?.trim();
        let args = between(t, "<command-args>", "</command-args>").unwrap_or("").trim();
        return Some(if args.is_empty() { name.to_owned() } else { format!("{name} {args}") });
    }
    let system = ["<local-command", "<command-message>", "<system-reminder>", "<bash-", "<user-prompt-submit-hook>", "Caveat:"];
    if system.iter().any(|p| t.starts_with(p)) || t.starts_with("[Request interrupted") {
        return None;
    }
    Some(text.to_owned())
}

fn between<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = s.find(open)? + open.len();
    let end = s[start..].find(close)? + start;
    Some(&s[start..end])
}

fn codex_items(v: &Value) -> Option<ChatItem> {
    let p = &v["payload"];
    match (v["type"].as_str()?, p["type"].as_str()?) {
        ("event_msg", "user_message") => {
            let text = p["message"].as_str()?;
            (!text.trim().is_empty()).then(|| ChatItem::new(Role::User, text))
        }
        ("event_msg", "agent_message") => {
            let text = p["message"].as_str()?;
            (!text.trim().is_empty()).then(|| ChatItem::new(Role::Assistant, text))
        }
        // Novšie verzie Codexu zapisujú správy aj akcie ako dokončené položky vlákna.
        ("event_msg", "item_completed") => codex_thread_item(&p["item"]),
        ("response_item", "function_call") => {
            let name = p["name"].as_str().unwrap_or("tool");
            let args = p["arguments"].as_str().and_then(|a| serde_json::from_str::<Value>(a).ok()).unwrap_or(Value::Null);
            match name {
                // Čakanie na príkaz, časovač či agenta nič nové neukáže.
                "wait" | "sleep" | "wait_agent" => None,
                "spawn_agent" => Some(ChatItem::tool("agent", args["task_name"].as_str().unwrap_or(""))),
                "send_message" | "followup_task" => Some(ChatItem::tool("agent", args["target"].as_str().unwrap_or(""))),
                "request_user_input" | "request_user_input_async" => codex_question(&args),
                _ => Some(ChatItem::tool(name, &tool_summary(&args))),
            }
        }
        // Kód, ktorým nový Codex volá nástroje; ukážu sa až ich dokončené položky (item_completed).
        ("response_item", "custom_tool_call") if p["name"] == "exec" => None,
        ("response_item", "custom_tool_call") => {
            let name = p["name"].as_str().unwrap_or("tool");
            let input = p["input"].as_str().unwrap_or("");
            Some(ChatItem::tool(name, &patch_summary(input)))
        }
        ("response_item", "local_shell_call") => Some(ChatItem::tool("shell", &command_text(&p["action"]["command"]))),
        _ => None,
    }
}

/// Dokončená položka vlákna Codexu: správa alebo akcia, ktorú agent vykonal.
fn codex_thread_item(item: &Value) -> Option<ChatItem> {
    let failed = item["status"] == "failed";
    let tool = |name: &str, text: &str| {
        let mut row = ChatItem::tool(name, text);
        if failed {
            row.text = format!("{} ✗", row.text);
        }
        row
    };
    match item["type"].as_str()? {
        kind @ ("UserMessage" | "AgentMessage") => {
            let role = if kind == "UserMessage" { Role::User } else { Role::Assistant };
            let parts: Vec<&str> = item["content"].as_array()?.iter()
                .filter(|c| c["type"].as_str().is_some_and(|t| t.eq_ignore_ascii_case("text")))
                .filter_map(|c| c["text"].as_str())
                .collect();
            let text = parts.join("\n\n");
            (!text.trim().is_empty()).then(|| ChatItem::new(role, &text))
        }
        "CommandExecution" => {
            let parsed = item["parsed_cmd"].as_array().map(Vec::as_slice).unwrap_or_default();
            let reads: Vec<&str> = parsed.iter().filter(|c| c["type"] == "read").filter_map(|c| c["path"].as_str().or(c["name"].as_str())).collect();
            if !parsed.is_empty() && reads.len() == parsed.len() {
                return Some(tool("read", &reads.join(", ")));
            }
            let mut text = command_text(&item["command"]);
            if let Some(code) = item["exit_code"].as_i64().filter(|c| *c != 0) {
                text = format!("{text} → exit {code}");
            }
            Some(ChatItem::tool("shell", &text))
        }
        "FileChange" => {
            let files: Vec<String> = item["changes"].as_object()?.iter().map(|(path, change)| {
                let name = file_name(path);
                let target = change["move_path"].as_str().map(file_name);
                match (change["type"].as_str(), target) {
                    (Some("add"), _) => format!("+{name}"),
                    (Some("delete"), _) => format!("−{name}"),
                    (_, Some(to)) => format!("{name} → {to}"),
                    _ => name.to_owned(),
                }
            }).collect();
            Some(tool("edit", &files.join(", ")))
        }
        "ImageView" => Some(tool("view_image", item["path"].as_str().map(file_name).unwrap_or(""))),
        "McpToolCall" => {
            let name = format!("{}/{}", item["server"].as_str().unwrap_or("mcp"), item["tool"].as_str().unwrap_or("tool"));
            Some(tool(&name, &tool_summary(&item["arguments"])))
        }
        "Extension" => match item["kind"].as_str()? {
            "clock.sleep" => None,
            "web.search" => {
                let action = &item["action"];
                let text = match action["type"].as_str() {
                    Some("openPage") => action["url"].as_str().unwrap_or_default().to_owned(),
                    Some("findInPage") => format!("„{}“ {}", action["pattern"].as_str().unwrap_or_default(), action["url"].as_str().unwrap_or_default()),
                    _ => item["query"].as_str().or(action["query"].as_str()).unwrap_or_default().to_owned(),
                };
                Some(tool("web", text.trim()))
            }
            "image_gen.generation" => Some(tool("image_gen", item["revisedPrompt"].as_str().unwrap_or_default())),
            kind => Some(tool(kind, item["query"].as_str().unwrap_or_default())),
        },
        "ContextCompaction" => Some(ChatItem::tool("compact", "")),
        // Správy (UserMessage/AgentMessage) a akcie výššie; zvyšok sú úvahy a interné kroky.
        _ => None,
    }
}

/// Otázka Codexu (request_user_input) ako správa agenta. Ovládanie jej okna v termináli
/// nie je overené, preto možnosti nie sú tlačidlá; odpovedá sa v termináli alebo správou.
fn codex_question(args: &Value) -> Option<ChatItem> {
    let blocks: Vec<String> = args["questions"].as_array()?.iter().filter_map(|q| {
        let title = q["title"].as_str().or(q["question"].as_str())?.trim();
        let options: Vec<String> = q["options"].as_array().into_iter().flatten()
            .filter_map(|o| o.as_str().or(o["label"].as_str()))
            .map(|o| format!("- {}", one_line(o)))
            .collect();
        Some(if options.is_empty() { format!("**{title}**") } else { format!("**{title}**\n\n{}", options.join("\n")) })
    }).collect();
    (!blocks.is_empty()).then(|| ChatItem::new(Role::Assistant, &blocks.join("\n\n")))
}

/// Posledná časť cesty; oddeľovač `/` aj `\` (cesta môže byť z iného systému ako desktop).
fn file_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).unwrap_or(path)
}

/// Najvýstižnejšie pole vstupu nástroja (príkaz, súbor, vzor...).
fn tool_summary(input: &Value) -> String {
    for key in ["command", "cmd"] {
        let text = command_text(&input[key]);
        if !text.is_empty() {
            return text;
        }
    }
    for key in ["file_path", "path", "notebook_path", "pattern", "url", "query", "description", "prompt", "skill"] {
        if let Some(s) = input[key].as_str() {
            return s.to_owned();
        }
    }
    String::new()
}

/// `["bash", "-lc", "npm test"]` → `npm test`; reťazec ostane.
fn command_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
            match parts.as_slice() {
                // bash -lc, sh -c, powershell.exe -Command, cmd /c (nie git -C dir)
                [shell, flag, script] if is_shell(shell) && (flag.starts_with('-') || flag.starts_with('/')) && flag.to_ascii_lowercase().contains('c') => (*script).to_owned(),
                _ => parts.join(" "),
            }
        }
        _ => String::new(),
    }
}

fn is_shell(program: &str) -> bool {
    let name = file_name(program).to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    ["bash", "sh", "zsh", "fish", "dash", "ksh", "powershell", "pwsh", "cmd"].contains(&name)
}

/// `apply_patch`: súbory, ktoré mení, nie celý diff.
fn patch_summary(input: &str) -> String {
    let files: Vec<&str> = input
        .lines()
        .filter_map(|l| ["*** Update File: ", "*** Add File: ", "*** Delete File: "].iter().find_map(|p| l.strip_prefix(p)))
        .collect();
    if files.is_empty() {
        input.lines().next().unwrap_or("").to_owned()
    } else {
        files.join(", ")
    }
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn claude(line: &str) -> Vec<ChatItem> {
        parse_line(Provider::Claude, line.as_bytes())
    }

    fn codex(line: &str) -> Vec<ChatItem> {
        parse_line(Provider::Codex, line.as_bytes())
    }

    #[test]
    fn claude_user_and_assistant_text() {
        assert_eq!(claude(r#"{"type":"user","message":{"role":"user","content":"ahoj"}}"#), vec![ChatItem::new(Role::User, "ahoj")]);
        let a = claude(r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"x"},{"type":"text","text":"**ok**"}]}}"#);
        assert_eq!(a, vec![ChatItem::new(Role::Assistant, "**ok**")]);
    }

    #[test]
    fn claude_tool_use_is_summarized() {
        let a = claude(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"npm\n test","description":"d"}}]}}"#);
        assert_eq!(a, vec![ChatItem { role: Role::Tool, text: "npm test".into(), name: Some("Bash".into()), options: None }]);
        let r = claude(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/a/b.rs"}}]}}"#);
        assert_eq!(r[0].text, "/a/b.rs");
    }

    #[test]
    fn claude_question_offers_options_only_for_one_single_choice_question() {
        let one = claude(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"Pick a color","header":"Color","multiSelect":false,"options":[{"label":"Red","description":"r"},{"label":"Green","description":"g"}]}]}}]}}"#);
        assert_eq!(one, vec![ChatItem {
            role: Role::Tool,
            text: "Pick a color".into(),
            name: Some("AskUserQuestion".into()),
            options: Some(vec!["Red".into(), "Green".into()]),
        }]);
        let multi = claude(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"Which?","multiSelect":true,"options":[{"label":"A"},{"label":"B"}]}]}}]}}"#);
        assert_eq!((multi[0].text.as_str(), multi[0].options.clone()), ("Which?", None));
        let two = claude(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"AskUserQuestion","input":{"questions":[{"question":"A?","options":[{"label":"x"}]},{"question":"B?","options":[{"label":"y"}]}]}}]}}"#);
        assert_eq!((two[0].text.as_str(), two[0].options.clone()), ("A?\nB?", None));
        let json = serde_json::to_string(&one[0]).unwrap();
        assert!(json.contains(r#""options":["Red","Green"]"#), "{json}");
        assert!(!serde_json::to_string(&ChatItem::new(Role::User, "x")).unwrap().contains("options"));
    }

    #[test]
    fn claude_skips_tool_results_meta_sidechain_and_system_inserts() {
        assert!(claude(r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"out"}]}}"#).is_empty());
        assert!(claude(r#"{"type":"user","isMeta":true,"message":{"content":"x"}}"#).is_empty());
        assert!(claude(r#"{"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"x"}]}}"#).is_empty());
        assert!(claude(r#"{"type":"user","message":{"content":"<local-command-stdout>x</local-command-stdout>"}}"#).is_empty());
        assert!(claude(r#"{"type":"user","message":{"content":"<system-reminder>x</system-reminder>"}}"#).is_empty());
        assert!(claude(r#"{"type":"summary","summary":"x"}"#).is_empty());
        assert!(claude("not json").is_empty());
    }

    #[test]
    fn claude_slash_command_shows_name_and_args() {
        let line = r#"{"type":"user","message":{"content":"<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args>opus</command-args>"}}"#;
        assert_eq!(claude(line), vec![ChatItem::new(Role::User, "/model opus")]);
    }

    #[test]
    fn codex_messages_and_tools() {
        assert_eq!(codex(r#"{"type":"event_msg","payload":{"type":"user_message","message":"fix it"}}"#), vec![ChatItem::new(Role::User, "fix it")]);
        assert_eq!(codex(r#"{"type":"event_msg","payload":{"type":"agent_message","message":"done"}}"#), vec![ChatItem::new(Role::Assistant, "done")]);
        // Ten istý text ako response_item by bol duplikát.
        assert!(codex(r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}}"#).is_empty());
        let shell = codex(r#"{"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":[\"bash\",\"-lc\",\"cargo test\"]}"}}"#);
        assert_eq!(shell, vec![ChatItem { role: Role::Tool, text: "cargo test".into(), name: Some("shell".into()), options: None }]);
        let patch = codex(r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","input":"*** Begin Patch\n*** Update File: src/a.rs\n@@\n-x\n+y\n*** Add File: b.md\n*** End Patch"}}"#);
        assert_eq!(patch[0].text, "src/a.rs, b.md");
        assert!(codex(r#"{"type":"event_msg","payload":{"type":"token_count"}}"#).is_empty());
        // Novší formát: dokončené položky vlákna.
        assert_eq!(codex(r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"fix it","text_elements":[]}]}}}"#), vec![ChatItem::new(Role::User, "fix it")]);
        assert_eq!(codex(r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"type":"Text","text":"done"}],"phase":"commentary"}}}"#), vec![ChatItem::new(Role::Assistant, "done")]);
        assert!(codex(r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Reasoning","summary_text":[]}}}"#).is_empty());
        assert!(codex(r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"image"}]}}}"#).is_empty());
    }

    fn item(json: &str) -> Vec<ChatItem> {
        codex(&format!(r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{json}}}}}"#))
    }

    fn row(name: &str, text: &str) -> Vec<ChatItem> {
        vec![ChatItem::tool(name, text)]
    }

    #[test]
    fn codex_code_mode_shows_completed_actions_instead_of_exec_code() {
        assert!(codex(r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","input":"text(await tools.exec_command({cmd:\"ls\"}))"}}"#).is_empty());
        assert_eq!(item(r#"{"type":"CommandExecution","command":["C:\\WINDOWS\\powershell.exe","-Command","npm test"],"parsed_cmd":[{"type":"unknown","cmd":"npm test"}],"status":"completed","exit_code":0}"#), row("shell", "npm test"));
        assert_eq!(item(r#"{"type":"CommandExecution","command":["/bin/bash","-lc","cargo test"],"parsed_cmd":[],"status":"failed","exit_code":101}"#), row("shell", "cargo test → exit 101"));
        assert_eq!(item(r#"{"type":"CommandExecution","command":["bash","-lc","cat README.md"],"parsed_cmd":[{"type":"read","cmd":"cat README.md","name":"README.md","path":"/p/README.md"}],"exit_code":0}"#), row("read", "/p/README.md"));
        assert_eq!(item(r#"{"type":"FileChange","changes":{"C:\\p\\a.py":{"type":"add","content":"x"},"/p/b.rs":{"type":"update","unified_diff":"","move_path":"/p/c.rs"},"/p/d.md":{"type":"update","unified_diff":"","move_path":null}},"status":"completed"}"#), row("edit", "b.rs → c.rs, d.md, +a.py"));
        assert_eq!(item(r#"{"type":"ImageView","path":"/tmp/shot.png"}"#), row("view_image", "shot.png"));
        assert_eq!(item(r#"{"type":"McpToolCall","server":"github","tool":"get_repo","arguments":{"query":"x"},"status":"failed"}"#), row("github/get_repo", "x ✗"));
        assert_eq!(item(r#"{"type":"Extension","kind":"web.search","query":"rust serde","action":{"type":"search","query":null,"queries":["rust serde"]},"results":[]}"#), row("web", "rust serde"));
        assert_eq!(item(r#"{"type":"Extension","kind":"web.search","query":"","action":{"type":"openPage","url":"https://a.dev"},"results":[]}"#), row("web", "https://a.dev"));
        assert_eq!(item(r#"{"type":"ContextCompaction","id":"1"}"#), row("compact", ""));
        assert!(item(r#"{"type":"Extension","kind":"clock.sleep","durationMs":1000}"#).is_empty());
        assert!(item(r#"{"type":"SubAgentActivity","kind":"started","agent_path":"/root/a"}"#).is_empty());
    }

    #[test]
    fn codex_function_calls_skip_waits_and_show_agents_and_questions() {
        let call = |name: &str, args: &str| codex(&format!(r#"{{"type":"response_item","payload":{{"type":"function_call","name":"{name}","arguments":{}}}}}"#, serde_json::to_string(args).unwrap()));
        assert!(call("wait", r#"{"cell_id":"1"}"#).is_empty());
        assert!(call("sleep", "{}").is_empty());
        assert_eq!(call("spawn_agent", r#"{"task_name":"review","message":"m"}"#), row("agent", "review"));
        assert_eq!(call("request_user_input_async", r#"{"questions":[{"title":"Which one?","options":["A","B"]}]}"#), vec![ChatItem::new(Role::Assistant, "**Which one?**\n\n- A\n- B")]);
        assert_eq!(call("shell", r#"{"command":["bash","-lc","ls"]}"#), row("shell", "ls"));
        // git -C dir nie je shell
        assert_eq!(command_text(&serde_json::json!(["git", "-C", "dir"])), "git -C dir");
    }

    #[test]
    fn long_text_is_clipped_on_char_boundary() {
        let long = "č".repeat(MAX_TEXT);
        let item = ChatItem::new(Role::Assistant, &long);
        assert!(item.text.len() <= MAX_TEXT + "…".len());
        assert!(item.text.ends_with('…'));
    }

    fn temp_file(name: &str) -> (PathBuf, File) {
        let dir = std::env::temp_dir().join(format!("pd-chat-{}-{name}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("s.jsonl");
        let file = File::create(&path).unwrap();
        (path, file)
    }

    fn user(text: &str) -> String {
        format!("{}\n", serde_json::json!({"type": "user", "message": {"content": text}}))
    }

    #[test]
    fn reader_resets_then_appends_and_waits_for_full_lines() {
        let (path, mut file) = temp_file("append");
        file.write_all(user("a").as_bytes()).unwrap();
        let line = user("b");
        let (head, tail) = line.split_at(5);
        file.write_all(head.as_bytes()).unwrap();
        let mut r = ChatReader::new(ChatSource { provider: Provider::Claude, agent_id: "x".into() });
        let p = path.clone();
        let u = r.poll_with(move || Some(p));
        assert!(u.reset);
        assert_eq!(u.items, vec![ChatItem::new(Role::User, "a")]);
        assert_eq!(r.poll_with(|| None), ChatUpdate::default());
        file.write_all(tail.as_bytes()).unwrap();
        file.write_all(user("c").as_bytes()).unwrap();
        let u = r.poll_with(|| None);
        assert!(!u.reset);
        assert_eq!(u.items, vec![ChatItem::new(Role::User, "b"), ChatItem::new(Role::User, "c")]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn reader_keeps_last_items_on_reset_and_restarts_when_truncated() {
        let (path, mut file) = temp_file("trunc");
        for i in 0..RESET_ITEMS + 5 {
            file.write_all(user(&i.to_string()).as_bytes()).unwrap();
        }
        let mut r = ChatReader::new(ChatSource { provider: Provider::Claude, agent_id: "x".into() });
        let p = path.clone();
        let u = r.poll_with(move || Some(p));
        assert_eq!(u.items.len(), RESET_ITEMS);
        assert_eq!(u.items[0].text, "5");
        drop(file);
        std::fs::write(&path, user("new")).unwrap();
        let u = r.poll_with(|| None);
        assert!(u.reset);
        assert_eq!(u.items, vec![ChatItem::new(Role::User, "new")]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn reset_reads_only_the_tail_of_a_large_file() {
        let (path, mut file) = temp_file("tail");
        let filler = user(&"x".repeat(1000));
        let count = (RESET_TAIL as usize / filler.len()) + 50;
        for _ in 0..count {
            file.write_all(filler.as_bytes()).unwrap();
        }
        file.write_all(user("last").as_bytes()).unwrap();
        let mut r = ChatReader::new(ChatSource { provider: Provider::Claude, agent_id: "x".into() });
        let p = path.clone();
        let u = r.poll_with(move || Some(p));
        assert!(u.reset);
        assert_eq!(u.items.last(), Some(&ChatItem::new(Role::User, "last")));
        assert!(u.items.iter().all(|i| i.text.len() == 1000 || i.text == "last"));
        file.write_all(user("next").as_bytes()).unwrap();
        assert_eq!(r.poll_with(|| None).items, vec![ChatItem::new(Role::User, "next")]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn reset_reaches_past_large_tool_output_for_earlier_messages() {
        let (path, mut file) = temp_file("bulky");
        for i in 0..3 {
            file.write_all(user(&format!("early {i}")).as_bytes()).unwrap();
        }
        // Riadky bez položiek chatu (napr. výstupy nástrojov); jeden je väčší než celý kus čítania.
        let bulk = |n: usize| format!("{}\n", serde_json::json!({"type": "progress", "data": "x".repeat(n)}));
        file.write_all(bulk(RESET_TAIL as usize + 1024).as_bytes()).unwrap();
        for _ in 0..3 {
            file.write_all(bulk(RESET_TAIL as usize / 2).as_bytes()).unwrap();
        }
        file.write_all(user("last").as_bytes()).unwrap();
        let mut r = ChatReader::new(ChatSource { provider: Provider::Claude, agent_id: "x".into() });
        let p = path.clone();
        let u = r.poll_with(move || Some(p));
        assert!(u.reset);
        let texts: Vec<_> = u.items.iter().map(|i| i.text.as_str()).collect();
        assert_eq!(texts, ["early 0", "early 1", "early 2", "last"]);
        file.write_all(user("next").as_bytes()).unwrap();
        assert_eq!(r.poll_with(|| None).items, vec![ChatItem::new(Role::User, "next")]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn codex_tool_output_is_recognized_from_the_line_start() {
        let out = r#"{"timestamp":"t","ordinal":1,"type":"response_item","payload":{"type":"custom_tool_call_output","output":"x"}}"#;
        assert!(is_codex_output(out.as_bytes()));
        assert!(is_codex_output(out.replace("custom_tool_call_output", "function_call_output").as_bytes()));
        let msg = r#"{"timestamp":"t","type":"event_msg","payload":{"type":"agent_message","message":"function_call_output"}}"#;
        assert!(!is_codex_output(msg.as_bytes()));
        assert_eq!(codex(msg).len(), 1);
    }

    #[test]
    fn missing_file_gives_empty_reset_once() {
        let mut r = ChatReader::new(ChatSource { provider: Provider::Codex, agent_id: "x".into() });
        assert_eq!(r.poll_with(|| None), ChatUpdate { reset: true, items: Vec::new() });
        assert_eq!(r.poll_with(|| panic!("throttled")), ChatUpdate::default());
    }

    #[test]
    fn source_parses_camel_case() {
        let s: ChatSource = serde_json::from_str(r#"{"provider":"codex","agentId":"a"}"#).unwrap();
        assert_eq!(s, ChatSource { provider: Provider::Codex, agent_id: "a".into() });
    }
}
