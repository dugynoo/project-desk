//! Priebežné čítanie session súborov agentov: tokeny, kontext a pri Codexe aj stav.
//! Súbor sa číta od miesta, kde sme naposledy skončili. Z riadkov berieme iba typ
//! udalosti, model a čísla; text konverzácie sa neukladá ani neposiela do UI.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
const SCAN_BUDGET: u64 = 8 * 1024 * 1024;
const READ_BUFFER: usize = 64 * 1024;
/// Horná hranica sledovaných úloh na pozadí; chráni pamäť pri poškodenom súbore.
const MAX_BACKGROUND_TASKS: usize = 64;
/// Zastavené relácie si chvíľu držia pozíciu v súbore, aby reštart nečítal históriu odznova.
const PARKED_LIMIT: usize = 16;
const PARKED_FOR: Duration = Duration::from_secs(600);

#[derive(Clone, Default, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub model: Option<String>,
    /// Vstup, ktorý nešiel z cache.
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    /// Veľkosť kontextu pri poslednej odpovedi.
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    /// Codex: koľko percent limitu je minuté a za aké obdobie.
    pub limit_used_percent: Option<f64>,
    pub limit_window_minutes: Option<u64>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Poll {
    pub stats: Stats,
    /// Latest known state, separate from new events so history does not notify.
    pub status: Option<String>,
    /// Nové stavové udalosti Codexu od posledného čítania (`task_started`, `task_complete`, `turn_aborted`).
    pub events: Vec<String>,
    /// Claude: úlohy na pozadí (príkazy, agenti) spustené týmto procesom, ktoré ešte neskončili.
    pub background_tasks: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Provider {
    Claude,
    Codex,
}

struct Watch {
    path: PathBuf,
    generation: u64,
    offset: u64,
    line_start: u64,
    history_end: Option<u64>,
    stats: Stats,
    /// Claude zapisuje jednu odpoveď do viacerých riadkov s rovnakým `message.id`.
    claude_msgs: HashMap<String, [u64; 4]>,
    /// Prvé čítanie prejde históriu kvôli súčtom, ale staré udalosti nehlási.
    primed: bool,
    status: Option<String>,
    /// Claude: ID bežiacich úloh na pozadí (len ID, nič z ich výstupu) a kedy najneskôr
    /// skončia (UTC ms): neperzistentný `Monitor` po `timeoutMs` expiruje bez správy o dokončení.
    background: HashMap<String, Option<u64>>,
    /// Claude: dokončené úlohy, ktorých spustenie sme ešte nevideli. Okamžite skončený príkaz
    /// môže mať správu o dokončení v súbore skôr než výsledok svojho spustenia.
    finished_early: VecDeque<String>,
}

/// One lock per agent: reading a large session file (up to `SCAN_BUDGET` per poll) holds only
/// that agent's entry, so other sessions' polls run in parallel. The maps are held only briefly.
type Entry = Arc<Mutex<Watch>>;

#[derive(Default)]
pub struct Watcher {
    watches: Mutex<HashMap<String, Entry>>,
    missing: Mutex<HashMap<String, Missing>>,
    parked: Mutex<HashMap<String, (Entry, Instant)>>,
}

// Negative discovery results only: parsing/history catch-up never backs off.
struct Missing {
    provider: Provider,
    generation: u64,
    retry_at: Instant,
    delay: Duration,
}

fn locate(
    missing: &mut HashMap<String, Missing>, id: &str, provider: Provider,
    generation: u64, now: Instant, find: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    if missing.get(id).is_some_and(|m| m.provider != provider || m.generation != generation) {
        missing.remove(id);
    }
    if missing.get(id).is_some_and(|m| now < m.retry_at) { return None; }
    if let Some(path) = find() {
        missing.remove(id);
        return Some(path);
    }
    let delay = missing.get(id).map_or(Duration::from_secs(3), |m| (m.delay * 2).min(Duration::from_secs(30)));
    missing.insert(id.to_owned(), Missing { provider, generation, retry_at: now + delay, delay });
    None
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

pub(crate) fn claude_projects() -> Option<PathBuf> {
    let dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).or_else(|| home().map(|h| h.join(".claude")))?;
    Some(dir.join("projects"))
}

fn sorted_dirs_desc(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|it| it.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect())
        .unwrap_or_default();
    out.sort();
    out.reverse();
    out
}

/// Claude: `projects/<priečinok projektu>/<id>.jsonl`.
pub(crate) fn find_claude(root: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    sorted_dirs_desc(root).into_iter().map(|d| d.join(&name)).find(|p| p.is_file())
}

/// Codex: `sessions/RRRR/MM/DD/rollout-<čas>-<id>.jsonl`, najnovšie dni najprv.
pub(crate) fn find_codex(root: &Path, id: &str) -> Option<PathBuf> {
    let suffix = format!("-{id}.jsonl");
    for year in sorted_dirs_desc(root) {
        for month in sorted_dirs_desc(&year) {
            for day in sorted_dirs_desc(&month) {
                let Ok(entries) = std::fs::read_dir(&day) else { continue };
                let found = entries.flatten().map(|e| e.path()).find(|p| {
                    p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&suffix))
                });
                if found.is_some() {
                    return found;
                }
            }
        }
    }
    None
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

#[derive(Deserialize)]
struct ClaudeLine {
    #[serde(rename = "type")]
    kind: String,
    message: Option<ClaudeMessage>,
    timestamp: Option<String>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    /// Výsledok nástroja; čítame len ID spustenej úlohy na pozadí.
    #[serde(rename = "toolUseResult")]
    tool_use_result: Option<ToolUseResult>,
    /// Claude ho zapíše len pri prerušení ťahu (Esc), keď hook `Stop` nepríde. Čítame len prítomnosť.
    #[serde(rename = "interruptedMessageId")]
    interrupted_message_id: Option<serde::de::IgnoredAny>,
    /// `queue-operation`: Claude si zaradí správu o dokončení úlohy na pozadí.
    operation: Option<String>,
    content: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ToolUseResult {
    #[serde(rename = "backgroundTaskId")]
    background_task_id: Option<String>,
    #[serde(rename = "agentId")]
    agent_id: Option<String>,
    #[serde(rename = "taskId")]
    task_id: Option<String>,
    status: Option<String>,
    /// `Monitor`: po tomto čase (ms) neperzistentný monitor sám skončí.
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
    persistent: Option<bool>,
    /// Výsledok `TaskStop`: zastavená úloha už správu o dokončení nepošle.
    #[serde(rename = "task_id")]
    stopped_task_id: Option<String>,
    task_type: Option<String>,
}

fn valid_task_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let len = text[start..].find(close)?;
    Some(&text[start..start + len])
}

/// ID úlohy, ktorej Claude práve oznamuje koniec (`<task-notification>` v rade správ).
fn finished_task(content: &str) -> Option<&str> {
    if !content.contains("<task-notification>") { return None; }
    let status = between(content, "<status>", "</status>")?;
    if !matches!(status, "completed" | "failed" | "killed" | "stopped") { return None; }
    between(content, "<task-id>", "</task-id>").filter(|id| valid_task_id(id))
}

#[derive(Deserialize)]
struct ClaudeMessage {
    id: Option<String>,
    model: Option<String>,
    usage: Option<ClaudeUsage>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ClaudeUsage {
    input_tokens: u64,
    cache_read_input_tokens: u64,
    cache_creation_input_tokens: u64,
    output_tokens: u64,
}

// Only metadata fields are deserialized. Unknown content is streamed past.
#[derive(Deserialize)]
struct CodexLine {
    #[serde(rename = "type")] kind: String,
    timestamp: Option<String>,
    payload: Option<CodexPayload>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct CodexPayload {
    #[serde(rename = "type")] kind: String,
    model: Option<String>,
    info: Option<TokenInfo>,
    rate_limits: Option<RateLimits>,
}
#[derive(Deserialize)]
struct TokenInfo {
    total_token_usage: Option<TokenUsage>,
    last_token_usage: Option<TokenUsage>,
    model_context_window: Option<u64>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct TokenUsage {
    input_tokens: u64,
    cached_input_tokens: u64,
    cache_write_input_tokens: u64,
    output_tokens: u64,
    total_tokens: Option<u64>,
}
#[derive(Deserialize)]
struct RateLimits { primary: Option<RateLimit> }
#[derive(Deserialize)]
struct RateLimit { used_percent: Option<f64>, window_minutes: Option<u64> }

impl Watch {
    fn claude_line(&mut self, reader: impl Read, events: &mut Vec<String>, historical: bool) {
        let Ok(l) = serde_json::from_reader::<_, ClaudeLine>(reader) else { return };
        if l.kind == "queue-operation" && l.operation.as_deref() == Some("enqueue") {
            if let Some(id) = l.content.as_deref().and_then(finished_task) {
                if self.background.remove(id).is_none() && !self.finished_early.iter().any(|f| f == id) {
                    if self.finished_early.len() >= MAX_BACKGROUND_TASKS { self.finished_early.pop_front(); }
                    self.finished_early.push_back(id.to_owned());
                }
            }
            return;
        }
        if l.kind == "user" && l.is_sidechain != Some(true) {
            if l.interrupted_message_id.is_some() {
                if !historical { events.push("interrupted".into()); }
                return;
            }
            if let Some(r) = l.tool_use_result {
                if let Some(id) = r.stopped_task_id.as_deref().filter(|_| r.task_type.is_some()) {
                    self.background.remove(id);
                    return;
                }
                let monitor = r.background_task_id.is_none() && r.status.is_none() && r.timeout_ms.is_some();
                let launched = r.background_task_id
                    .or(if r.status.as_deref() == Some("async_launched") || monitor { r.agent_id.or(r.task_id) } else { None });
                // Úlohy predošlého procesu s ním skončili; po obnovení ich nepočítame.
                let timestamp = l.timestamp.as_deref().and_then(crate::codex::parse_utc_ms);
                let stale = self.generation != 0 && timestamp.map_or(historical, |at| at < self.generation);
                if let Some(id) = launched.filter(|id| valid_task_id(id) && !stale) {
                    if let Some(i) = self.finished_early.iter().position(|f| *f == id) {
                        self.finished_early.remove(i);
                        return;
                    }
                    let deadline = if monitor && r.persistent != Some(true) {
                        timestamp.zip(r.timeout_ms).map(|(at, ms)| at.saturating_add(ms))
                    } else { None };
                    if self.background.len() < MAX_BACKGROUND_TASKS { self.background.insert(id, deadline); }
                }
            }
            return;
        }
        let Some(msg) = l.message.filter(|_| l.kind == "assistant") else { return };
        let (Some(id), Some(u)) = (msg.id, msg.usage) else { return };
        if msg.model.as_deref().is_some_and(|m| !m.starts_with('<')) {
            self.stats.model = msg.model;
        }
        let new = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens];
        let old = self.claude_msgs.insert(id, new).unwrap_or_default();
        let s = &mut self.stats;
        for (total, (n, o)) in
            [&mut s.input_tokens, &mut s.cache_read_tokens, &mut s.cache_write_tokens, &mut s.output_tokens].into_iter().zip(new.iter().zip(old))
        {
            *total = (*total + n).saturating_sub(o);
        }
        s.context_tokens = Some(new.iter().sum());
    }

    fn codex_line(&mut self, reader: impl Read, events: &mut Vec<String>, historical: bool) {
        let Ok(v) = serde_json::from_reader::<_, CodexLine>(reader) else { return };
        let Some(p) = v.payload else { return };
        match v.kind.as_str() {
            "turn_context" => {
                if p.model.is_some() { self.stats.model = p.model; }
            }
            "event_msg" => match p.kind.as_str() {
                "token_count" => {
                    if let Some(info) = p.info {
                        if let Some(total) = info.total_token_usage {
                            let s = &mut self.stats;
                            s.cache_read_tokens = total.cached_input_tokens;
                            s.input_tokens = total.input_tokens.saturating_sub(total.cached_input_tokens);
                            s.cache_write_tokens = total.cache_write_input_tokens;
                            s.output_tokens = total.output_tokens;
                            s.context_tokens = info.last_token_usage.and_then(|u| u.total_tokens);
                            s.context_window = info.model_context_window;
                        }
                    }
                    if let Some(limit) = p.rate_limits.and_then(|r| r.primary) {
                        if let Some(pct) = limit.used_percent {
                            self.stats.limit_used_percent = Some(pct);
                            self.stats.limit_window_minutes = limit.window_minutes;
                        }
                    }
                }
                "task_started" | "task_complete" | "turn_started" | "turn_complete" | "turn_aborted" => {
                    // A resumed CLI does not continue the old process's active turn.
                    // Retain usage totals, but accept state only from this launch.
                    let timestamp = v.timestamp.as_deref().and_then(crate::codex::parse_utc_ms);
                    if self.generation != 0 && timestamp.map_or(historical, |at| at < self.generation) { return; }
                    self.status = Some(p.kind.clone());
                    if !historical { events.push(p.kind); }
                }
                _ => {}
            },
            _ => {}
        }
    }

    // Scan with fixed memory, then deserialize each complete record directly
    // from disk. Serde skips conversation content rather than allocating a Value.
    // Keep offsets only: an unfinished giant line is not retained or rescanned.
    fn read_new(&mut self, provider: Provider) -> std::io::Result<Vec<String>> {
        let mut file = File::open(&self.path)?;
        let len = file.metadata()?.len();
        if len < self.offset || (!self.primed && self.history_end.is_some_and(|end| len < end)) {
            let path = std::mem::take(&mut self.path);
            let generation = self.generation;
            *self = Watch::new(path);
            self.generation = generation;
        }
        let history_end = *self.history_end.get_or_insert(len);
        if len == self.offset {
            self.primed = self.offset >= history_end;
            return Ok(Vec::new());
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut records = BufReader::with_capacity(READ_BUFFER, File::open(&self.path)?);
        records.seek(SeekFrom::Start(self.line_start))?;
        let mut remaining = (len - self.offset).min(SCAN_BUDGET);
        let mut buf = [0u8; READ_BUFFER];
        let mut events = Vec::new();
        while remaining > 0 {
            let count = file.read(&mut buf[..remaining.min(READ_BUFFER as u64) as usize])?;
            if count == 0 { break; }
            let base = self.offset;
            for (i, byte) in buf[..count].iter().enumerate() {
                if *byte != b'\n' { continue; }
                let end = base + i as u64 + 1;
                let mut reader = (&mut records).take(end - self.line_start);
                match provider {
                    Provider::Claude => self.claude_line(&mut reader, &mut events, end <= history_end),
                    Provider::Codex => self.codex_line(&mut reader, &mut events, end <= history_end),
                }
                // Malformed JSON can return early; keep the next record aligned.
                std::io::copy(&mut reader, &mut std::io::sink())?;
                self.line_start = end;
            }
            self.offset += count as u64;
            remaining -= count as u64;
        }
        self.primed = self.offset >= history_end;
        Ok(events)
    }

    fn new(path: PathBuf) -> Self {
        Watch { path, generation: 0, offset: 0, line_start: 0, history_end: None, stats: Stats::default(), claude_msgs: HashMap::new(), primed: false, status: None, background: HashMap::new(), finished_early: VecDeque::new() }
    }

    /// A new launch keeps the read position and usage totals; only live state
    /// (status, background tasks) belongs to the previous process. Unread lines
    /// written before the restart count as history, so they raise no events.
    fn set_generation(&mut self, generation: u64) {
        if self.generation == generation { return; }
        self.generation = generation;
        self.status = None;
        self.background.clear();
        self.finished_early.clear();
        self.history_end = None;
        self.primed = false;
    }

    /// Bežiace úlohy na pozadí; expirované monitory zabudne.
    fn running_tasks(&mut self, now_ms: u64) -> u32 {
        self.background.retain(|_, deadline| deadline.is_none_or(|d| d > now_ms));
        self.background.len() as u32
    }
}

impl Watcher {
    /// Called after the serialized frontend poll. Removed watches are parked for
    /// a while (metadata only) so a restart resumes reading; later ones re-read from disk.
    pub fn retain(&self, active_ids: &[String]) {
        if let Ok(mut watches) = self.watches.lock() {
            let gone: Vec<String> = watches.keys().filter(|id| !active_ids.contains(id)).cloned().collect();
            if let Ok(mut parked) = self.parked.lock() {
                let now = Instant::now();
                for id in gone {
                    if let Some(w) = watches.remove(&id) { parked.insert(id, (w, now)); }
                }
                parked.retain(|_, (_, at)| now.duration_since(*at) < PARKED_FOR);
                while parked.len() > PARKED_LIMIT {
                    let Some(oldest) = parked.iter().min_by_key(|(_, (_, at))| *at).map(|(id, _)| id.clone()) else { break };
                    parked.remove(&oldest);
                }
            } else {
                watches.retain(|id, _| active_ids.contains(id));
            }
            if watches.is_empty() { *watches = HashMap::new(); }
        }
        if let Ok(mut missing) = self.missing.lock() {
            missing.retain(|id, _| active_ids.contains(id));
            if missing.is_empty() { *missing = HashMap::new(); }
        }
    }

    fn entry(&self, provider: Provider, agent_id: &str, generation: u64) -> Option<Entry> {
        {
            let mut watches = self.watches.lock().ok()?;
            if let Some(w) = watches.get(agent_id) { return Some(w.clone()); }
            if let Some((w, _)) = self.parked.lock().ok()?.remove(agent_id) {
                watches.insert(agent_id.to_owned(), w.clone());
                return Some(w);
            }
        }
        // The directory scan runs without the watch map, so known agents keep polling meanwhile.
        let path = {
            let mut missing = self.missing.lock().ok()?;
            locate(&mut missing, agent_id, provider, generation, Instant::now(), || match provider {
                Provider::Claude => find_claude(&claude_projects()?, agent_id),
                Provider::Codex => find_codex(&crate::codex::sessions_root()?, agent_id),
            })?
        };
        // Another poll may have found it first; keep that entry and its read position.
        Some(self.watches.lock().ok()?.entry(agent_id.to_owned()).or_insert_with(|| Arc::new(Mutex::new(Watch::new(path)))).clone())
    }

    pub fn poll(&self, provider: Provider, agent_id: &str, generation: u64) -> Option<Poll> {
        if !valid_id(agent_id) {
            return None;
        }
        let entry = self.entry(provider, agent_id, generation)?;
        let mut w = entry.lock().ok()?;
        w.set_generation(generation);
        let events = w.read_new(provider).ok()?;
        if !w.primed { return None; }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        let background_tasks = w.running_tasks(now);
        Some(Poll { stats: w.stats.clone(), status: w.status.clone(), events, background_tasks })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn missing_files_back_off_then_recover_and_reset_on_restart() {
        let mut missing = HashMap::new();
        let mut now = Instant::now();
        for seconds in [3, 6, 12, 24, 30, 30] {
            assert!(locate(&mut missing, "id", Provider::Codex, 1, now, || None).is_none());
            now += Duration::from_secs(seconds) - Duration::from_millis(1);
            assert!(locate(&mut missing, "id", Provider::Codex, 1, now, || panic!("scan before deadline")).is_none());
            now += Duration::from_millis(1);
        }
        let path = PathBuf::from("found.jsonl");
        assert_eq!(locate(&mut missing, "id", Provider::Codex, 1, now, || Some(path.clone())), Some(path));
        assert!(missing.is_empty());
        locate(&mut missing, "id", Provider::Codex, 1, now, || None);
        let mut scanned = false;
        locate(&mut missing, "id", Provider::Codex, 2, now, || { scanned = true; None });
        assert!(scanned, "new launch must bypass the previous deadline");
        let watcher = Watcher { missing: Mutex::new(missing), ..Watcher::default() };
        watcher.retain(&[]);
        assert!(watcher.missing.lock().unwrap().is_empty());
    }

    #[test]
    fn resumed_codex_ignores_old_turns_but_keeps_usage_and_current_events() {
        let path = temp_file("resume-generation.jsonl");
        let launch = crate::codex::parse_utc_ms("2026-10-25T12:00:00.000Z").unwrap();
        append(&path, concat!(
            "{\"timestamp\":\"2026-10-25T11:00:00.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":42}}}}\n",
        ));
        let mut w = Watch::new(path.clone());
        w.set_generation(launch);
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status, None, "old unfinished turn is not live work");
        assert_eq!(w.stats.input_tokens, 42);
        append(&path, "{\"timestamp\":\"2026-10-25T12:00:01.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["task_started"]);
        w.set_generation(launch); // Ordinary polling must not re-prime history.
        append(&path, "{\"timestamp\":\"2026-10-25T12:00:02.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["task_complete"]);
        w.set_generation(launch + 3_000); // Rapid restart, before watcher retention.
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status, None);
        assert_eq!(w.stats.input_tokens, 42);
        std::fs::write(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n").unwrap();
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.generation, launch + 3_000);
        assert_eq!(w.status, None, "undated historical state is not live work");
        append(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_started\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["turn_started"]);
    }

    #[test]
    fn first_poll_keeps_current_launch_state_without_historical_notifications() {
        let path = temp_file("early-turn.jsonl");
        append(&path, "{\"timestamp\":\"2026-10-25T12:00:01.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_started\"}}\n");
        let mut w = Watch::new(path);
        w.set_generation(crate::codex::parse_utc_ms("2026-10-25T12:00:00.000Z").unwrap());
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("turn_started"));
    }

    #[test]
    fn giant_partial_record_is_streamed_without_losing_metadata() {
        let path = temp_file("large.jsonl");
        append(&path, r#"{"type":"assistant","message":{"content":""#);
        let block = vec![b'x'; READ_BUFFER];
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        for _ in 0..160 { f.write_all(&block).unwrap(); }
        drop(f);
        let mut w = Watch::new(path.clone());
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.offset, SCAN_BUDGET);
        assert!(!w.primed);
        assert_eq!(w.line_start, 0);
        w.read_new(Provider::Claude).unwrap();
        let end = w.offset;
        assert!(w.primed);
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.offset, end);
        append(&path, concat!(r#"","id":"big","usage":{"output_tokens":42}}}"#, "\n"));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.stats.output_tokens, 42);
        assert_eq!(w.line_start, w.offset);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn truncated_file_and_malformed_record_preserve_following_events() {
        let path = temp_file("reset.jsonl");
        append(&path, concat!("invalid record\n", r#"{"type":"event_msg","payload":{"type":"task_started"}}"#, "\n"));
        let mut w = Watch::new(path.clone());
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("task_started"));
        std::fs::write(&path, concat!(r#"{"type":"event_msg","payload":{"type":"turn_complete"}}"#, "\n")).unwrap();
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("turn_complete"));
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn retention_drops_closed_metadata_but_preserves_active_accounting() {
        let watcher = Watcher::default();
        let mut active = Watch::new(PathBuf::new());
        active.claude_msgs.insert("message".into(), [1, 2, 3, 4]);
        watcher.watches.lock().unwrap().insert("active".into(), Arc::new(Mutex::new(active)));
        watcher.watches.lock().unwrap().insert("closed".into(), Arc::new(Mutex::new(Watch::new(PathBuf::new()))));
        watcher.retain(&["active".into()]);
        {
            let watches = watcher.watches.lock().unwrap();
            assert_eq!(watches.len(), 1);
            assert_eq!(watches["active"].lock().unwrap().claude_msgs["message"], [1, 2, 3, 4]);
        }
        watcher.retain(&[]);
        assert_eq!(watcher.watches.lock().unwrap().capacity(), 0);
        let parked = watcher.parked.lock().unwrap();
        assert!(parked.contains_key("closed") && parked.contains_key("active"), "stopped sessions park their position");
    }

    #[test]
    fn one_agent_reading_does_not_block_another() {
        let watcher = Arc::new(Watcher::default());
        let (busy, free) = ("00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002");
        let path = temp_file("free.jsonl");
        append(&path, concat!(r#"{"type":"assistant","message":{"id":"m","usage":{"output_tokens":7}}}"#, "
"));
        watcher.watches.lock().unwrap().insert(busy.into(), Arc::new(Mutex::new(Watch::new(PathBuf::new()))));
        watcher.watches.lock().unwrap().insert(free.into(), Arc::new(Mutex::new(Watch::new(path.clone()))));
        let held = watcher.watches.lock().unwrap()[busy].clone();
        let _reading = held.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let other = watcher.clone();
        std::thread::spawn(move || tx.send(other.poll(Provider::Claude, free, 0)).unwrap());
        let poll = rx.recv_timeout(Duration::from_secs(5)).expect("blocked by another agent's read").unwrap();
        assert_eq!(poll.stats.output_tokens, 7);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn parked_watches_are_capped() {
        let watcher = Watcher::default();
        for i in 0..PARKED_LIMIT + 4 {
            watcher.watches.lock().unwrap().insert(format!("s{i}"), Arc::new(Mutex::new(Watch::new(PathBuf::new()))));
            watcher.retain(&[]);
        }
        assert_eq!(watcher.parked.lock().unwrap().len(), PARKED_LIMIT);
    }

    #[test]
    fn restart_resumes_reading_without_replaying_history() {
        let path = temp_file("restart-offset.jsonl");
        let launch = crate::codex::parse_utc_ms("2026-10-25T12:00:00.000Z").unwrap();
        append(&path, concat!(
            "{\"timestamp\":\"2026-10-25T12:00:01.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":42}}}}\n",
        ));
        let mut w = Watch::new(path.clone());
        w.set_generation(launch);
        w.read_new(Provider::Codex).unwrap();
        let offset = w.offset;
        // Written by the old process after the last poll, then a restart.
        append(&path, "{\"timestamp\":\"2026-10-25T12:00:02.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}\n");
        w.set_generation(launch + 10_000);
        assert_eq!(w.offset, offset, "restart keeps the read position");
        assert!(w.read_new(Provider::Codex).unwrap().is_empty(), "pre-restart lines raise no events");
        assert!(w.primed);
        assert_eq!(w.status, None);
        assert_eq!(w.stats.input_tokens, 42);
        append(&path, "{\"timestamp\":\"2026-10-25T12:00:11.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["task_started"]);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn history_across_scan_batches_stays_silent_then_reports_live_events() {
        let path = temp_file("history.jsonl");
        // A large ignored record before historical status, split across polls.
        append(&path, r#"{"type":"ignored","content":""#);
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        let block = [b'x'; READ_BUFFER];
        for _ in 0..129 { f.write_all(&block).unwrap(); }
        drop(f);
        append(&path, concat!("\"}\n", r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#, "\n"));
        let mut w = Watch::new(path.clone());
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert!(!w.primed);
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert!(w.primed);
        assert_eq!(w.status.as_deref(), Some("task_complete"));
        append(&path, concat!(r#"{"type":"event_msg","payload":{"type":"task_started"}}"#, "\n"));
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["task_started"]);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn claude_reports_a_live_interrupt_only() {
        let path = temp_file("interrupt.jsonl");
        let interrupt = r#"{"type":"user","isSidechain":false,"message":{"role":"user","content":[{"type":"text","text":"tajné"}]},"interruptedMessageId":"msg_1","timestamp":"2026-11-29T21:21:46Z"}"#;
        append(&path, &format!("{interrupt}
"));
        let mut w = Watch::new(path.clone());
        assert!(w.read_new(Provider::Claude).unwrap().is_empty(), "staré prerušenie z histórie nič nehlási");
        append(&path, &format!("{}
{interrupt}
", launch("2026-11-29T21:21:40Z", r#"{"stdout":"tajné"}"#)));
        assert_eq!(w.read_new(Provider::Claude).unwrap(), vec!["interrupted"]);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    fn temp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pd-usage-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn append(path: &Path, text: &str) {
        std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn claude_counts_each_message_once_and_keeps_partial_line() {
        let path = temp_file("c.jsonl");
        let msg = |id: &str, out: u64| {
            format!(r#"{{"type":"assistant","message":{{"id":"{id}","model":"claude-opus-5-5","content":[{{"type":"text","text":"tajné"}}],"usage":{{"input_tokens":2,"cache_read_input_tokens":100,"cache_creation_input_tokens":10,"output_tokens":{out}}}}}}}"#)
        };
        append(&path, &format!("{}\n{}\n{{\"type\":\"user\",\"message\":{{\"content\":\"ahoj\"}}}}\n", msg("a", 5), msg("a", 7)));
        let mut w = Watch::new(path.clone());
        w.read_new(Provider::Claude).unwrap();
        assert_eq!((w.stats.input_tokens, w.stats.output_tokens, w.stats.cache_read_tokens), (2, 7, 100));

        let second = msg("b", 3);
        append(&path, &second[..20]);
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.stats.output_tokens, 7, "rozpísaný riadok sa ešte nepočíta");
        append(&path, &format!("{}\n", &second[20..]));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.stats.output_tokens, 10);
        assert_eq!(w.stats.context_tokens, Some(115));
        assert_eq!(w.stats.model.as_deref(), Some("claude-opus-5-5"));
        assert!(!format!("{:?}", w.stats).contains("tajné"));
    }

    fn launch(at: &str, result: &str) -> String {
        format!(r#"{{"type":"user","timestamp":"{at}","message":{{"role":"user","content":[{{"type":"tool_result","content":"tajné"}}]}},"toolUseResult":{result}}}"#)
    }
    fn finished(id: &str, status: &str) -> String {
        format!(r#"{{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-10T10:00:09Z","content":"<task-notification>\n<task-id>{id}</task-id>\n<status>{status}</status>\n<summary>tajné</summary>\n</task-notification>"}}"#)
    }

    #[test]
    fn claude_counts_background_tasks_until_their_notification() {
        let path = temp_file("bg.jsonl");
        let lines = [
            launch("2026-11-10T10:00:01Z", r#"{"stdout":"","backgroundTaskId":"bqb8ny80g"}"#),
            launch("2026-11-10T10:00:02Z", r#"{"agentId":"a617685e019838fc7","isAsync":true,"status":"async_launched"}"#),
            launch("2026-11-10T10:00:03Z", r#"{"agentId":"a1","status":"completed"}"#),
            launch("2026-11-10T10:00:04Z", r#""plain string result""#),
            r#"{"type":"user","isSidechain":true,"timestamp":"2026-11-10T10:00:05Z","toolUseResult":{"backgroundTaskId":"sidechain"}}"#.to_owned(),
        ];
        append(&path, &format!("{}\n", lines.join("\n")));
        let mut w = Watch::new(path.clone());
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.background.len(), 2, "len bash a agent spustené na pozadí z hlavnej konverzácie");
        append(&path, &format!("{}\n{}\n", finished("bqb8ny80g", "running"), finished("nepoznám", "completed")));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.background.len(), 2, "priebežná správa ani cudzia úloha nič nekončí");
        append(&path, &format!("{}\n{}\n", finished("bqb8ny80g", "completed"), finished("a617685e019838fc7", "killed")));
        w.read_new(Provider::Claude).unwrap();
        assert!(w.background.is_empty());
        append(&path, &format!("{}\n{}\n", launch("2026-11-10T10:00:10Z", r#"{"backgroundTaskId":"b5h2kttf4"}"#),
            launch("2026-11-10T10:00:11Z", r#"{"message":"tajné","task_id":"b5h2kttf4","task_type":"local_bash","command":"tajné"}"#)));
        w.read_new(Provider::Claude).unwrap();
        assert!(w.background.is_empty(), "TaskStop končí úlohu bez správy o dokončení");
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn claude_does_not_count_a_task_whose_notification_was_written_before_its_launch() {
        let path = temp_file("bg-reordered.jsonl");
        // Okamžite skončený príkaz: Claude zapíše správu o dokončení skôr než výsledok spustenia.
        append(&path, &format!("{}\n", finished("bvz8gdgcv", "completed")));
        let mut w = Watch::new(path.clone());
        w.read_new(Provider::Claude).unwrap();
        append(&path, &format!("{}\n", launch("2026-11-10T10:00:08Z", r#"{"backgroundTaskId":"bvz8gdgcv"}"#)));
        w.read_new(Provider::Claude).unwrap();
        assert!(w.background.is_empty(), "úloha skončila skôr, než sa zapísalo jej spustenie");
        append(&path, &format!("{}\n", launch("2026-11-10T10:00:10Z", r#"{"backgroundTaskId":"b5h2kttf4"}"#)));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.background.len(), 1, "ostatné úlohy sa počítajú ďalej");
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn claude_counts_monitors_until_they_end_or_expire() {
        let path = temp_file("bg-monitor.jsonl");
        append(&path, &format!("{}\n{}\n",
            launch("2026-11-10T10:00:01Z", r#"{"taskId":"bv7h93xa3","timeoutMs":1800000,"persistent":false}"#),
            launch("2026-11-10T10:00:02Z", r#"{"taskId":"bpersist1","timeoutMs":1800000,"persistent":true}"#)));
        let mut w = Watch::new(path.clone());
        w.read_new(Provider::Claude).unwrap();
        let start = crate::codex::parse_utc_ms("2026-11-10T10:00:01Z").unwrap();
        assert_eq!(w.running_tasks(start + 60_000), 2, "monitor beží ako úloha na pozadí");
        append(&path, &format!("{}\n", finished("bpersist1", "completed")));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.running_tasks(start + 60_000), 1, "koniec streamu končí monitor");
        assert_eq!(w.running_tasks(start + 1_800_001), 0, "neperzistentný monitor po timeoutMs expiruje bez správy");
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn claude_ignores_background_tasks_of_a_previous_launch() {
        let path = temp_file("bg-resume.jsonl");
        append(&path, &format!("{}\n", launch("2026-11-10T10:00:01Z", r#"{"backgroundTaskId":"old"}"#)));
        let mut w = Watch::new(path.clone());
        w.set_generation(crate::codex::parse_utc_ms("2026-11-10T11:00:00Z").unwrap());
        w.read_new(Provider::Claude).unwrap();
        assert!(w.background.is_empty());
        append(&path, &format!("{}\n", launch("2026-11-10T11:00:05Z", r#"{"backgroundTaskId":"new"}"#)));
        w.read_new(Provider::Claude).unwrap();
        assert_eq!(w.background.keys().collect::<Vec<_>>(), [&"new".to_owned()]);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn finished_task_reads_only_terminal_status_and_valid_id() {
        assert_eq!(finished_task("<task-notification><task-id>b1</task-id><status>failed</status></task-notification>"), Some("b1"));
        assert_eq!(finished_task("<task-id>b1</task-id><status>completed</status>"), None);
        assert_eq!(finished_task("<task-notification><task-id>../x</task-id><status>completed</status>"), None);
    }

    #[test]
    fn codex_restores_working_state_and_waits_for_complete_lines() {
        let path = temp_file("state.jsonl");
        append(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_started\"}}\n");
        let mut w = Watch::new(path.clone());
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("turn_started"));
        append(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_complete\"}}");
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("turn_started"));
        append(&path, "\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["turn_complete"]);
        assert_eq!(w.status.as_deref(), Some("turn_complete"));
    }

    #[test]
    fn codex_reports_only_new_events_and_takes_totals() {
        let path = temp_file("x.jsonl");
        append(
            &path,
            concat!(
                r#"{"type":"turn_context","payload":{"model":"gpt-5.5"}}"#, "\n",
                r#"{"type":"event_msg","payload":{"type":"task_started"}}"#, "\n",
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50},"last_token_usage":{"total_tokens":900},"model_context_window":258400},"rate_limits":{"primary":{"used_percent":3.0,"window_minutes":10080}}}}"#, "\n",
                r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#, "\n",
            ),
        );
        let mut w = Watch::new(path.clone());
        assert!(w.read_new(Provider::Codex).unwrap().is_empty(), "história sa ako udalosti nehlási");
        assert_eq!(w.status.as_deref(), Some("task_complete"));
        let s = &w.stats;
        assert_eq!((s.input_tokens, s.cache_read_tokens, s.output_tokens), (200, 800, 50));
        assert_eq!((s.context_tokens, s.context_window), (Some(900), Some(258400)));
        assert_eq!((s.limit_used_percent, s.limit_window_minutes), (Some(3.0), Some(10080)));
        assert_eq!(s.model.as_deref(), Some("gpt-5.5"));

        append(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["task_started"]);
        assert_eq!(w.status.as_deref(), Some("task_started"));
        assert!(w.read_new(Provider::Codex).unwrap().is_empty());
        assert_eq!(w.status.as_deref(), Some("task_started"));
        append(&path, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_aborted\"}}\n");
        assert_eq!(w.read_new(Provider::Codex).unwrap(), vec!["turn_aborted"]);
        assert_eq!(w.status.as_deref(), Some("turn_aborted"));
    }

    /// Ručná kontrola: `PD_CLAUDE_ID=... PD_CODEX_ID=... cargo test real_usage -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_usage() {
        let w = Watcher::default();
        for (p, var) in [(Provider::Claude, "PD_CLAUDE_ID"), (Provider::Codex, "PD_CODEX_ID")] {
            if let Ok(id) = std::env::var(var) {
                println!("{p:?}: {:?}", w.poll(p, &id, 0).map(|r| (r.stats, r.background_tasks)));
            }
        }
    }

    #[test]
    fn finds_codex_file_by_id() {
        let root = temp_file("unused").parent().unwrap().join("sessions");
        let day = root.join("2026").join("10").join("22");
        std::fs::create_dir_all(&day).unwrap();
        let id = "01a164e3-08bf-7b21-b0a9-6f2ef53df350";
        std::fs::write(day.join(format!("rollout-2026-10-22T20-32-42-{id}.jsonl")), "").unwrap();
        assert!(find_codex(&root, id).is_some());
        assert!(find_codex(&root, "01a164e3-0000-7b21-b0a9-6f2ef53df350").is_none());
        assert!(!valid_id("../../etc/passwd"));
    }
}
