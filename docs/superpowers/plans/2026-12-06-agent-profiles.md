# Agenti v projekte: plán implementácie

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Z necommitnutého prototypu komunikácie agentov spraviť riadnu funkciu Project Desku: knižnicu profilov agentov pri projekte, agentov vytvorených z profilov a ich vzájomné správy cez MCP nástroje Project Desku.

**Architecture:** Agent je session s `agentProfileId`. Profily sú v `state.json` pri projekte. Pri spustení dostane agent MCP server Project Desku (vlastné exe v režime `--project-desk-mcp`): Claude cez `--mcp-config`, Codex cez `-c`. MCP proces posiela volania na loopback `/agent` hook servera. Frontendový broker (`agent-messaging.ts`) rozhoduje, drží správy len v pamäti a do terminálu cieľa píše krátke oznámenie cez `createSubmitter`. Pravidlá profilu idú agentovi cez `initialize.instructions` MCP servera a pätu `read_messages`.

**Tech Stack:** Tauri 2 / Rust (tiny_http, serde_json), vanilla TypeScript, Node test runner, xterm.js.

**Spec:** `docs/superpowers/specs/2026-12-06-agent-messaging-design.md`

## Global Constraints

- Commit len so súhlasom používateľa. Kroky „Commit“ sa vykonajú, iba ak to používateľ pre toto vykonanie povolil. Inak zostanú zmeny necommitnuté a správa commitu sa uvedie v zhrnutí tasku. Žiadny push ani release.
- Produkčný Project Desk nikdy nezatváraj a nezapisuj do jeho `state.json`. Naživo testuj len cez `npm run app:dev` so syntetickými projektmi v scratchpade.
- Text správ agentov žije len v pamäti frontendu: nikdy na disk, do hookov, watcherov ani na mobil. Do terminálu ide len oznámenie s menom odosielateľa.
- Text profilu (meno, rola, pravidlá) nikdy nejde do príkazového riadku ani do premenných prostredia, len cez MCP vlastnej session.
- Codex nastavenia len cez `-c` pri spustení. Nikdy nezapisuj `~/.codex/config.toml`, `~/.claude` ani do priečinka projektu. Nikdy nepoužívaj `--dangerously-bypass-hook-trust`.
- Do shell príkazov sa neinterpolujú mená, cesty ani text. Príkaz používa len `envRef(...)` premenné. Session id musí byť UUID, inak sa nič nezapíše.
- Hook server zostáva na `127.0.0.1` s tokenom. Hlavičky sú `X-Project-Desk-Token` a `X-Project-Desk-Session`.
- Limity: meno profilu max 60 znakov a v projekte jedinečné (bez ohľadu na veľkosť písmen), rola max 200 znakov na jednom riadku, pravidlá max 4000 znakov, správa max 8000 znakov. Provider profilu je len `"claude" | "codex"`.
- Poistky: najviac 2 odpovede na jednu správu, 10 správ v projekte bez zásahu používateľa, 30 správ za 10 minút na projekt, záznam max 300 správ.
- Všetky nové UI texty sú v en/sk/cs (`src/i18n.ts`) a `src/i18n.test.ts` musí prechádzať. `src/ipc.ts` je zladený s Rustom (`src/ipc.test.ts`).
- Polia prototypu `Project.agentMessaging` a `Session.role` sa nemigrujú (prototyp nikdy nevyšiel), len sa odstránia.
- Antigravity nemôže byť agent. Claude session na pozadí (`background: true`) nemôže byť agent. Agent má vždy `background: false`.
- Po dokončení nesmie v kóde zostať žiadna značka `SPIKE`.

## Review Focus

1. **Agentovi sa odoberie alebo zmaže profil, kým mu čaká správa.** Oznámenie sa nesmie napísať do session, ktorá je už klasická. Čakajúce správy sa zrušia. Test: `held message to a session that is no longer an agent is cancelled` (Task 7).
2. **Existujúci `state.json` bez profilov.** Po načítaní a uložení nesmie pribudnúť `agentProfiles` ani `agentProfileId`, aby starší build a záloha zostali rovnaké. Test: `state without profiles round-trips without new keys` (Task 3).
3. **Codex agent, keď sa override nedá zostaviť** (apostrof v ceste exe alebo projektu na Windows). Spustí sa bez `-c $PROJECT_DESK_CODEX_MCP`, bez rozbitého príkazu, a pod názvom ukáže „bez nástrojov“. Test: `codex agent without supported paths launches without the MCP flag` (Task 6).
4. **Reštart appky, keď agenti bežali.** Starý priečinok `mcp/` sa pri štarte vyprázdni a konfigurácia sa zapíše pri spustení skôr, než ju CLI číta. Test: `reset_mcp_dir_removes_stale_configs_and_allows_new_ones` (Task 4).
5. **Dvaja agenti s rovnakým menom.** Správa podľa mena nesmie ísť náhodnému z nich. Vráti chybu s pokynom použiť id. Test: `two agents with the same name are addressed only by id` (Task 7).

---

### Task 1: Vetva a prenesenie prototypu

**Files:**
- Modify (riešenie konfliktov): `src/main.ts`, `src/model.ts`, `src/model.test.ts`, `src/ipc.ts`

**Interfaces:**
- Produces: vetva `feat/agent-profiles` z `master` (`e80f9da`) s necommitnutými zmenami prototypu, návrhom a týmto plánom.

- [ ] **Step 1: Over východisko**

Run: `git status --short` a `git log --oneline -1 master`.
Expected: vetva `spike/agent-messaging`, zmeny prototypu necommitnuté, `master` na `e80f9da`.

- [ ] **Step 2: Prenes zmeny na novú vetvu**

Run: `git stash push -u -m agent-spike`, potom `git switch -c feat/agent-profiles master` a `git stash pop`.
Expected: konflikty len v súboroch zo zoznamu vyššie. Pri konflikte stash zostane uložený, nemaž ho, kým build neprejde.

- [ ] **Step 3: Vyrieš konflikty**

- `src/main.ts`: `onTyped` volá všetky tri: `lastTyped.set(id, Date.now()); agentUpdates.input(id); agentMessaging.userInput(id);`. Ostatné zmeny z `master` (`createSubmitter`, `submit` v `remote` a `createTemplates`) zostanú.
- `src/model.test.ts`: zachovaj testy z oboch strán.
- `src/model.ts`, `src/ipc.ts`: zachovaj obe strany.

- [ ] **Step 4: Over, že všetko prechádza**

Run: `npm test` a `npm run build`.
Expected: PASS. Potom `git stash drop`.

- [ ] **Step 5: Commit** (len so súhlasom; inak zmeny zostanú necommitnuté)

Spolu s Taskom 3 až 8. Navrhovaná správa: `feat(agents): agent profiles per project and messaging between agents`.

---

### Task 2: Overenie Claude a Codexu (bez produkčného kódu)

Výsledok určí štyri hodnoty, ktoré používajú Task 4, 6 a 9. Zapíš ho na koniec tohto tasku do sekcie **Výsledok**.

**Files:**
- Create: `C:\Users\adria\AppData\Local\Temp\claude\s\192910395168\scratchpad\mcp-probe\probe.mjs` a `probe.json` (mimo repozitára)

**Interfaces:**
- Produces:
  - `CLAUDE_ALLOW`: argument, ktorý predschváli nástroje servera `project-desk` (očakávané `--allowedTools mcp__project-desk`);
  - `CODEX_APPROVAL`: TOML fragment do Codex override, ktorý predschváli jeho nástroje, alebo „netreba“;
  - `INSTRUCTIONS_OK`: pre Claude aj Codex áno/nie, či použijú `instructions` dlhé 4000+ znakov celé;
  - `RULES_NOTICE_PROVIDERS`: providery, ktoré inštrukcie ignorujú alebo orežú.

- [ ] **Step 1: Napíš sondu**

`probe.mjs` je stdio MCP server v Node (JSON-RPC po riadkoch):
- `initialize` vráti `instructions` = ~3900 znakov výplne a na konci vetu `The canary word is HERON-4721.`;
- `tools/list` vráti nástroj `probe`;
- `tools/call` vráti text `pong-9183`.

`probe.json` je `{"mcpServers":{"probe":{"type":"stdio","command":"node","args":["<absolútna cesta k probe.mjs>"]}}}`.

- [ ] **Step 2: Claude: inštrukcie**

Run (cwd scratchpad): `claude -p "What is the canary word in the probe MCP server's instructions? Answer with the word only." --mcp-config probe.json`
Expected: `HERON-4721`. Ak chýba, presuň kanárika na začiatok a zopakuj. Tak sa rozlíši orezanie (začiatok áno, koniec nie) od ignorovania.

- [ ] **Step 3: Claude: predschválenie**

Run: `claude -p "Call the probe tool and answer with its output only." --mcp-config probe.json`, potom to isté s `--allowedTools mcp__probe` pred `--mcp-config`.
Expected: prvé volanie nástroj nespustí (chýba povolenie), druhé vráti `pong-9183`.

- [ ] **Step 4: Codex: inštrukcie a schvaľovanie**

Run: `codex exec -c "mcp_servers.probe={command='node',args=['<cesta>']}" "<otázka z kroku 2>"` a to isté s otázkou z kroku 3.
Over aj `codex --version`. V konfiguračnej referencii Codexu (developers.openai.com/codex) nájdi, či sa interaktívny Codex pýta na volania MCP nástrojov a ktorý kľúč pod `mcp_servers.<name>` ich predschváli. Interaktívne správanie sa overí naživo v Tasku 11.

- [ ] **Step 5: Zapíš výsledok**

Doplň do sekcie nižšie verzie CLI a štyri hodnoty z Interfaces.

**Výsledok** (2026-12-06, Claude Code 2.1.337, codex-cli 0.174.0, Windows):
- `CLAUDE_ALLOW` = `--allowedTools mcp__project-desk` (pred `--mcp-config`). Bez neho Claude nástroj nespustí (sonda nedostala `tools/call`), s ním vráti `pong-9183`.
- `CODEX_APPROVAL` = `default_tools_approval_mode='approve'` vnútri inline tabuľky: `mcp_servers.project-desk={command='…',args=[…],default_tools_approval_mode='approve'}`. Bez neho `codex exec` volanie zrušil („interactive approval is unavailable in exec mode“), Codex sa teda na MCP nástroje pýta. S ním volanie prešlo bez chyby konfigurácie.
- `INSTRUCTIONS_OK`: Claude áno, Codex áno. Oba vrátili kanárika na konci ~3930 znakov inštrukcií. Dlhšie inštrukcie neoverené.
- `RULES_NOTICE_PROVIDERS`: žiadne, Task 9 sa preskočí.
- Oba CLI pošlú pred `initialize` aj požiadavku `server/discover`. Neznáma metóda s id dostane chybu JSON-RPC, čo nevadí.
- Interaktívne schvaľovanie v Codexe sa overí naživo v Tasku 11.

---

### Task 3: Dáta profilov (`model.ts`)

**Files:**
- Modify: `src/model.ts` (typy `Project`, `Session`, `parseState`, nové funkcie)
- Test: `src/model.test.ts`

Polia prototypu (`Project.agentMessaging`, `Session.role`) tu ešte zostanú. `npm run build` spúšťa `tsc`, takže build musí prechádzať po každom tasku. Polia odstráni Task 7, keď zmiznú ich posledné použitia.

**Interfaces:**
- Produces (všetko export z `src/model.ts`):
  - `type AgentProvider = "claude" | "codex"`
  - `interface AgentProfile { id: string; name: string; role: string; rules: string; provider: AgentProvider }`
  - `Project.agentProfiles?: AgentProfile[]`, `Session.agentProfileId?: string`
  - `PROFILE_NAME_MAX = 60`, `ROLE_MAX = 200` (zostáva), `RULES_MAX = 4000`
  - `normalizeRole(value: unknown): string | undefined` (zostáva)
  - `normalizeProfileName(value: unknown): string | undefined`: zbalí medzery, orezanie, max 60
  - `normalizeRules(value: unknown): string`: `\r\n` → `\n`, `trim()`, max 4000
  - `parseProfile(raw: unknown): AgentProfile | undefined`: id je UUID, meno aj rola neprázdne, provider claude|codex
  - `profileNameTaken(profiles: readonly AgentProfile[], name: string, exceptId?: string): boolean` (bez ohľadu na veľkosť písmen)
  - `numberedName(taken: (name: string) => boolean, base: string, max?: number): string`: vráti `base`, inak `base 2`, `base 3`…; základ oreže tak, aby výsledok mal najviac `max` znakov (predvolene 60)
  - `agentProfile(state: PersistedState, s: Session): AgentProfile | undefined`: profil z projektu session, len pre claude/codex a `!s.background`
  - `copyProfile(source: AgentProfile, into: readonly AgentProfile[], id: string): AgentProfile`
  - `deleteProfile(state: PersistedState, projectId: string, profileId: string): number`: počet sessions, ktoré prestali byť agentmi
  - `agentToolsState(o: { agent: boolean; running: boolean; tools: boolean; possible: boolean }): "restart" | "unavailable" | undefined`

- [ ] **Step 1: Napíš padajúce testy**

```ts
const P1 = "11111111-1111-4111-8111-111111111111", P2 = "22222222-2222-4222-8222-222222222222";
const profile = (o = {}) => ({ id: P1, name: "Reviewer", role: "Reviewer: robí review", rules: "R", provider: "codex", ...o });

test("profily agentov prežijú uloženie a neplatné vypadnú", () => {
  const raw = { projects: [{ id: "p", name: "P", path: "/p", agentProfiles: [
    profile({ name: "  Re  viewer ", role: "a\n b", rules: "x\r\ny  " }),
    profile({ id: "nie-uuid" }), profile({ id: P2, name: "reviewer" }), profile({ id: P2, name: "" }),
    profile({ id: P2, name: "Iný", role: " " }), profile({ id: P2, name: "AGY", provider: "antigravity" }),
    profile({ id: P2, name: "Dlhý", rules: "r".repeat(5000) }),
  ] }], sessions: [] };
  const p = parseState(JSON.stringify(raw)).state.projects[0];
  assert.deepEqual(p.agentProfiles?.map(x => x.name), ["Re viewer", "Dlhý"]);
  assert.equal(p.agentProfiles?.[0].role, "a b");
  assert.equal(p.agentProfiles?.[0].rules, "x\ny");
  assert.equal(p.agentProfiles?.[1].rules.length, 4000);
});

test("state without profiles round-trips without new keys", () => {
  const raw = { projects: [{ id: "p", name: "P", path: "/p" }], sessions: [{ id: "s", projectId: "p", provider: "claude", title: "A" }] };
  const saved = JSON.parse(JSON.stringify(parseState(JSON.stringify(raw)).state));
  assert.equal("agentProfiles" in saved.projects[0], false);
  assert.equal("agentProfileId" in saved.sessions[0], false);
});

test("agentProfileId zostane len pri profile vlastného projektu a nie na pozadí", () => {
  // projekty p (profil P1) a q (bez profilov); sessions:
  // a: claude v p s P1 → zostane; b: codex v q s P1 → zahodí sa; c: claude v p s P1 a background → zahodí sa;
  // d: shell v p s P1 → zahodí sa; e: claude v p s neznámym UUID → zahodí sa
  // assert: agentProfile(state, a)?.id === P1, ostatné bez agentProfileId
});

test("numberedName čísluje a zmestí sa do limitu", () => {
  const taken = new Set(["reviewer", "reviewer 2"]);
  assert.equal(numberedName(n => taken.has(n.toLowerCase()), "Reviewer"), "Reviewer 3");
  assert.equal(numberedName(() => false, "Tester"), "Tester");
  assert.equal(numberedName(n => n === "x".repeat(60), "x".repeat(60)).length, 60);
});

test("copyProfile dá nové id a číslo pri zhode mena; deleteProfile spraví agentov klasickými", () => {
  // copyProfile(profile(), [profile()], P2) → { id: P2, name: "Reviewer 2", ostatné rovnaké }
  // deleteProfile(state, "p", P1) vráti 2 pri dvoch agentoch, ich agentProfileId zmizne, profil zmizne
});

test("agentToolsState hovorí, kedy treba reštart a kedy nástroje nebudú", () => {
  assert.equal(agentToolsState({ agent: true, running: true, tools: false, possible: true }), "restart");
  assert.equal(agentToolsState({ agent: true, running: false, tools: false, possible: false }), "unavailable");
  assert.equal(agentToolsState({ agent: true, running: true, tools: true, possible: true }), undefined);
  assert.equal(agentToolsState({ agent: false, running: true, tools: false, possible: true }), undefined);
});
```

- [ ] **Step 2: Over, že padajú**

Run: `npm test`
Expected: FAIL, funkcie nie sú definované.

- [ ] **Step 3: Implementuj v `src/model.ts`**

- `parseState`: profily cez `parseProfile`. Neskorší duplikát id alebo mena sa zahodí. `agentProfiles` sa pridá do projektu len pri neprázdnom zozname. `agentProfileId` sa overí po načítaní projektov.
- `agentToolsState`: `"unavailable"`, keď `agent && !possible`. `"restart"`, keď `agent && running && !tools && possible`. Inak `undefined`.

- [ ] **Step 4: Over, že prechádzajú**

Run: `npm test` a `npm run lint`
Expected: PASS.

---

### Task 4: Konfigurácia MCP pri spustení (Rust)

**Files:**
- Modify: `src-tauri/src/hooks.rs` (MCP konfigurácie, priečinok `mcp/`, smerovanie `/agent`)
- Modify: `src-tauri/src/lib.rs` (`SpawnArgs.agent`, `AppInfo.codex_agent_tools`, `pty_spawn`, `pty_kill`)
- Test: `src-tauri/src/hooks.rs` (`#[cfg(test)]`)

**Interfaces:**
- Consumes: `CODEX_APPROVAL` z Tasku 2.
- Produces:
  - `pub const MCP_SERVER: &str = "project-desk"` (premenovanie z `desk`)
  - `HookServer.mcp_dir: PathBuf` (`<hook dir>/mcp`)
  - `pub fn reset_mcp_dir(dir: &Path) -> std::io::Result<()>`: zmaže priečinok s obsahom a vytvorí prázdny, volá sa v `start`
  - `pub fn write_mcp_config(dir: &Path, executable: &Path, endpoint: &Path, session: &str) -> Result<PathBuf, String>`: zapíše `<dir>/<session>.json`. Ne-UUID vráti `Err` a nič nezapíše.
  - `pub fn remove_mcp_config(dir: &Path, session: &str)`: ne-UUID ignoruje, chýbajúci súbor nevadí
  - `pub fn mcp_codex_override(executable, endpoint, session) -> Option<String>`: `mcp_servers.project-desk={command='…',args=[…]}`, prípadne doplnené o `CODEX_APPROVAL`
  - `pub fn codex_mcp_supported(executable: &Path, endpoint: &Path) -> bool`: žiadna cesta neobsahuje `'`
  - `enum Route { Agent(String), Hook, BadRequest, Forbidden }` a `fn route(authorized: bool, url: &str, post: bool, session: Option<&str>) -> Route`
  - `fn known_agent_tool(name: &str) -> bool`: `list_sessions`, `send_message`, `read_messages`, `instructions`
  - IPC: `SpawnArgs.agent: bool` (`#[serde(default)]`), `AppInfo.codexAgentTools: bool`

- [ ] **Step 1: Napíš padajúce testy**

```rust
const S: &str = "11111111-1111-4111-8111-111111111111";

#[test]
fn mcp_config_is_written_only_for_uuid_sessions() {
    let dir = tempdir(); // podľa vzoru existujúcich testov v hooks.rs
    let path = write_mcp_config(&dir, Path::new("/app/desk"), Path::new("/h/endpoint.json"), S).unwrap();
    let v: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(v["mcpServers"]["project-desk"]["args"], json!([crate::agent_mcp::ARG, "/h/endpoint.json", S]));
    assert!(write_mcp_config(&dir, Path::new("/a"), Path::new("/e"), "../x").is_err());
    remove_mcp_config(&dir, "../x");
    remove_mcp_config(&dir, S);
    assert!(!path.exists());
}

#[test]
fn reset_mcp_dir_removes_stale_configs_and_allows_new_ones() {
    // stale <dir>/<S>.json → reset_mcp_dir → súbor zmizol, priečinok existuje, write_mcp_config znova funguje
}

#[test]
fn codex_override_uses_literal_strings_and_rejects_quotes() {
    let o = mcp_codex_override(Path::new("C:/app/desk.exe"), Path::new("C:/h/e.json"), S).unwrap();
    assert!(o.starts_with("mcp_servers.project-desk={command='C:/app/desk.exe',args=["));
    assert!(mcp_codex_override(Path::new("C:/it's/desk.exe"), Path::new("C:/h/e.json"), S).is_none());
    assert!(mcp_codex_override(Path::new("C:/a.exe"), Path::new("C:/h/e.json"), "nie-uuid").is_none());
    assert!(!codex_mcp_supported(Path::new("C:/it's/desk.exe"), Path::new("C:/h/e.json")));
}

#[test]
fn agent_route_needs_token_post_and_uuid_session() {
    assert!(matches!(route(true, "/agent", true, Some(S)), Route::Agent(s) if s == S));
    assert!(matches!(route(true, "/agent", true, None), Route::BadRequest));
    assert!(matches!(route(true, "/agent", true, Some("x")), Route::BadRequest));
    assert!(matches!(route(false, "/agent", true, Some(S)), Route::Forbidden));
    assert!(matches!(route(true, "/hook", true, Some(S)), Route::Hook));
    assert!(matches!(route(true, "/agent", false, Some(S)), Route::Forbidden));
    assert!(known_agent_tool("instructions") && !known_agent_tool("rm"));
}
```

- [ ] **Step 2: Over, že padajú**

Run: `npm run build` a potom `cargo test --manifest-path src-tauri/Cargo.toml hooks`
Expected: FAIL (funkcie chýbajú).

- [ ] **Step 3: Implementuj**

- `hooks.rs`: funkcie z Interfaces. `start` volá `reset_mcp_dir`, cyklus požiadaviek ide cez `route`, `agent_tool` overuje `known_agent_tool`.
- `lib.rs` / `pty_spawn`: MCP premenné prostredia len pri `args.agent && UUID`:
  - Claude: `write_mcp_config` a `MCP_CONFIG_ENV`;
  - Codex: `mcp_codex_override` a `CODEX_MCP_ENV`.
- `pty_kill`: `hooks::remove_mcp_config`, ak hooky bežia.
- `app_info`: `codex_agent_tools = hooks.is_some() && codex_mcp_supported(...)`.

- [ ] **Step 4: Over, že prechádzajú**

Run: `cargo test --manifest-path src-tauri/Cargo.toml` a `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS, bez varovaní.

---

### Task 5: Inštrukcie MCP servera z appky (`agent_mcp.rs`)

**Files:**
- Modify: `src-tauri/src/agent_mcp.rs`
- Test: `src-tauri/src/agent_mcp.rs` (`#[cfg(test)]`)

**Interfaces:**
- Consumes: `known_agent_tool("instructions")` z Tasku 4.
- Produces:
  - `fn handle(msg: &Value, fetch: &dyn Fn(&str, &Value) -> Result<Value, String>) -> Option<Value>`
  - `const FALLBACK_INSTRUCTIONS: &str` (dnešný statický text)
  - `initialize` zavolá `fetch("instructions", &json!({}))` a pri `{"ok": true, "text": t}` s neprázdnym `t` vráti `instructions = t`, inak `FALLBACK_INSTRUCTIONS`
  - `serverInfo.name` = `"project-desk"`

- [ ] **Step 1: Napíš padajúce testy**

```rust
#[test]
fn initialize_uses_instructions_from_desk() {
    let fetch = |tool: &str, _: &Value| { assert_eq!(tool, "instructions"); Ok(json!({"ok": true, "text": "RULES"})) };
    let out = handle(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}), &fetch).unwrap();
    assert_eq!(out["result"]["instructions"], "RULES");
}

#[test]
fn initialize_falls_back_when_desk_does_not_answer() {
    let fetch = |_: &str, _: &Value| Err("gone".to_owned());
    let out = handle(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}), &fetch).unwrap();
    assert_eq!(out["result"]["instructions"], FALLBACK_INSTRUCTIONS);
}

#[test]
fn tools_call_forwards_name_and_arguments() {
    // fetch zachytí (tool, args); tools/call {name: "send_message", arguments: {"text": "x"}}
    // → zachytené ("send_message", {"text":"x"}); odpoveď {"ok": false, "text": "no"} → isError true, content[0].text "no"
}
```

Existujúci test uprav na `handle(..., &fetch)` (notifikácia bez odpovede, `-32601`, 3 nástroje).

- [ ] **Step 2: Over, že padajú**

Run: `cargo test --manifest-path src-tauri/Cargo.toml agent_mcp`
Expected: FAIL (nesedí signatúra `handle`).

- [ ] **Step 3: Implementuj**

`run_if_requested` odovzdá closure s `call_desk(&endpoint, &session, tool, args)`. Popis `list_sessions` hovorí o agentoch projektu a ich roliach, nie o „Antigravity“.

- [ ] **Step 4: Over, že prechádzajú**

Run: `cargo test --manifest-path src-tauri/Cargo.toml` a clippy ako v Tasku 4.
Expected: PASS.

---

### Task 6: Spúšťanie agenta vo frontende

**Files:**
- Modify: `src/ipc.ts` (`SpawnArgs.agent`, `AppInfo.codexAgentTools`, `AgentToolRequest.tool` + `"instructions"`)
- Modify: `src/model.ts` (`agentCommand`, `agentToolsPossible`)
- Modify: `src/terminal-lifecycle.ts` (`LifecycleRuntime.messagingTools`, `getInfo`, `start`)
- Test: `src/model.test.ts`, `src/terminal-lifecycle.test.ts`, `src/ipc.test.ts` (len spustiť)

**Interfaces:**
- Consumes: `agentProfile` (Task 3), `CLAUDE_ALLOW` (Task 2), `SpawnArgs.agent` a `AppInfo.codexAgentTools` (Task 4).
- Produces:
  - `agentToolsPossible(s: Pick<Session, "provider" | "background">, o: { hooks: boolean; codexAgentTools: boolean }): boolean` = `!s.background && o.hooks && (claude || (codex && o.codexAgentTools))`
  - `agentCommand(s, settings, platform, hooksEnabled, messaging = false)`: pri Claude s `messaging` na konci `${CLAUDE_ALLOW} --mcp-config ${envRef(platform, "PROJECT_DESK_MCP_CONFIG")}`; pri Codexe `-c ${envRef(platform, "PROJECT_DESK_CODEX_MCP")}` (ako v prototype)
  - `LifecycleRuntime.messagingTools?: boolean`: nastaví sa pri každom `start`
  - `getInfo(): { platform; hooksEnabled; codexAgentTools }`

- [ ] **Step 1: Napíš padajúce testy**

```ts
test("agentCommand pridá MCP len agentovi s nástrojmi", () => {
  // claude agent, windows, hooks, messaging → končí "--allowedTools mcp__project-desk --mcp-config $env:PROJECT_DESK_MCP_CONFIG"
  // claude bez messaging → bez "--mcp-config"; claude background s messaging → bez "--mcp-config"
  // codex s messaging → obsahuje "-c $env:PROJECT_DESK_CODEX_MCP" (aj pri resume pred id)
});

test("codex agent without supported paths launches without the MCP flag", () => {
  assert.equal(agentToolsPossible({ provider: "codex" }, { hooks: true, codexAgentTools: false }), false);
  assert.equal(agentToolsPossible({ provider: "claude", background: true }, { hooks: true, codexAgentTools: true }), false);
  assert.equal(agentToolsPossible({ provider: "claude" }, { hooks: true, codexAgentTools: false }), true);
});
```

V `terminal-lifecycle.test.ts`: fixture `getInfo` vráti aj `codexAgentTools: true`. Nový test `agent session starts with messaging tools, classic without`:
- session s `agentProfileId` profilu projektu (claude) → `pty_spawn` dostane `args.agent === true`, `args.command` obsahuje `--mcp-config` a `rt.messagingTools === true`;
- po odobratí profilu a reštarte → `agent === false` a `messagingTools === false`.

- [ ] **Step 2: Over, že padajú**

Run: `npm test`
Expected: FAIL.

- [ ] **Step 3: Implementuj**

V `start`: `const tools = agentProfile(getState(), s) !== undefined && agentToolsPossible(s, { hooks, codexAgentTools })`. Hodnotu `tools` odovzdaj do `agentCommand`, `rt.messagingTools` a `pty_spawn args.agent`. V `main.ts` doplň `info.codexAgentTools` do `getInfo`.

- [ ] **Step 4: Over, že prechádzajú**

Run: `npm test`
Expected: PASS vrátane `ipc.test.ts` (názvy a argumenty sedia s Rustom).

---

### Task 7: Broker správ pre agentov s profilom

**Files:**
- Modify: `src/submit.ts` (parameter `onEntered`), test `src/submit.test.ts`
- Modify: `src/agent-messaging-rules.ts`, test `src/agent-messaging-rules.test.ts`
- Modify: `src/agent-messaging.ts`
- Create: `src/agent-messaging.test.ts`
- Modify: `src/main.ts` (zapojenie závislostí)
- Modify: `src/model.ts`, `src/model.test.ts` (odstránenie polí prototypu)
- Modify: `src/sidebar.ts` (len odstránenie použití prototypu; nové UI je v Tasku 8)

**Interfaces:**
- Consumes: `agentProfile`, `AgentProfile` (Task 3), `LifecycleRuntime.messagingTools` (Task 6), `createSubmitter` (`master`).
- Produces:
  - `submit(id: string, text: string, typed = false, onEntered?: () => void): Promise<void>`: `onEntered` sa zavolá po prvom Enteri, pred opakovaniami
  - v rules:
    - `interface AgentInfo { id: string; title: string; provider: Provider; role?: string }`
    - `agentRulesText(o: { title: string; role: string; rules: string }): string`
    - `instructionsText(o: { title: string; role: string; rules: string }): string` = úvod o oznámeniach + `agentRulesText` + spoločné `RULES`
    - `formatInbox(inbox, sender: (id: string) => AgentInfo | undefined, own: { title: string; role: string; rules: string }): string` (päta = `agentRulesText(own)` + `RULES`)
    - texty odmietnutí `NOT_AGENT_TEXT`, `NO_TOOLS_TEXT(name)`, `STOPPED_TEXT`
  - `createAgentMessaging(deps)`, kde `deps` sú:
    - `getState`, `statusOf`, `modal`, `select`, `save`, `renderSidebar`, `toast`, `announceFinished`;
    - `runtimes: ReadonlyMap<string, { running: boolean; messagingTools?: boolean }>`;
    - `submit(id, text, typed?, onEntered?)`, `write(id, data)` (Esc), `reply(requestId, result)`;
    - voliteľne `now?(): number` a `timer?(fn: () => void, ms: number): void`.
  - Vracia `{ onRequest, request, show, activity, busy, stop, stopped, count, unseen, seen, userInput, turnStarted, quietFinish, statusChanged }`:
    - `request(req): Promise<AgentToolResult>` je jadro `onRequest` pre testy;
    - `stopped(projectId): boolean`;
    - `toggle` a `editRole` zmiznú.

- [ ] **Step 1: Napíš padajúce testy**

`submit.test.ts`: `onEntered fires after the first Enter and before retries`. Codex, pozorovateľný, status sa nezmení: poradie zápisov `paste`, `\r`, potom `onEntered`, potom ďalší `\r`.

`agent-messaging-rules.test.ts`: `formatInbox ends with the reader's role and rules`. Päta obsahuje rolu, pravidlá a `RULES`. Odosielateľ s rolou je v hlavičke správy.

`agent-messaging.test.ts`, fixture:
- projekt `p` s profilmi Implementer (claude) a Reviewer (codex);
- sessions `a` (agent Implementer), `b` (agent Reviewer) a `c` (klasická claude);
- `runtimes` a, b, c bežia, `messagingTools` true pri a, b;
- `statusOf` → `"done"`, `submit` a `write` zapisujú do poľa, `reply` nič.

```ts
test("list_sessions shows only agents with profile, role and messages flag", async () => {
  const r = await m.request(req("a", "list_sessions"));
  const v = JSON.parse(r.text);
  assert.deepEqual(v.sessions.map(s => s.id), ["a", "b"]);
  assert.equal(v.sessions[1].role, "Reviewer: robí review");
  assert.equal(v.sessions[1].messages, true);
  assert.equal(v.sessions[0].you, true);
});
test("a session that is not an agent is refused", ...);        // request z "c" → ok false, text === NOT_AGENT_TEXT
test("message to an agent without tools is refused", ...);     // b.messagingTools = false → send a→b ok false, obsahuje "restart"
test("send types a notice and read_messages returns text with the reader's rules", ...);
  // submit dostal ("b", text začínajúci "[Project Desk] New message from agent \"Implementer\"")
  // read_messages z "b" obsahuje text správy aj pravidlá profilu Reviewer
test("read_messages without new messages still returns own role and rules", ...);
test("instructions return the caller's rules", ...);           // tool "instructions" z "a" → obsahuje rolu a pravidlá Implementer
test("after Stop messages are refused until the user types in the project", ...);
  // m.stop(p) → send a→b ok false (STOPPED_TEXT); m.userInput("a") → send a→b ok true
test("a notice waits while the user is typing", ...);          // m.userInput("b"), send a→b → ok, text obsahuje "waits", submit nevolaný
test("held message to a session that is no longer an agent is cancelled", ...);
  // userInput("b"), send a→b (čaká), delete b.agentProfileId, m.statusChanged() → submit nevolaný, správa v show() zrušená
test("two agents with the same name are addressed only by id", ...);
  // b.title = "Implementer" (ako a); tretí agent d posiela to:"Implementer" → ok false, obsahuje "use the id"
```

- [ ] **Step 2: Over, že padajú**

Run: `npm test`
Expected: FAIL.

- [ ] **Step 3: Implementuj**

- `submit.ts`: volaj `onEntered?.()` hneď po prvom zápise `"\r"`.
- `agent-messaging.ts`:
  - Agent = `agentProfile(state, s)`. Odstráň `AGENTS`, `ENTER_DELAY_MS` a vlastné písanie paste/Enter.
  - `deliver` spustí `deps.submit(target.id, messageNotice(from), false, onEntered)`. Na odpoveď nástroja čaká len do `onEntered` alebo do zlyhania zápisu, nie na opakované Entery (hook server čaká najviac 10 s).
  - `list_sessions` vráti pri každom agentovi `id`, `name` (titulok session), `provider`, `profile` (meno profilu), `role`, `status`, `running`, `messages` (`messagingTools`) a pri vlastnej `you: true`. Rolu číta živo z profilu.
  - `handle` overuje v tomto poradí:
    1. volajúci je agent (`NOT_AGENT_TEXT`);
    2. `instructions`, `read_messages` a `list_sessions` odpovedia hneď;
    3. pri `send_message`: `stopped` (`STOPPED_TEXT`), poistky z prototypu, cieľ beží, cieľ má `messagingTools` (`NO_TOOLS_TEXT`).
  - `flush` zruší neprečítané správy a čakajúce oznámenie pre cieľ, ktorý už nie je agent.
  - `stop` pridá projekt do `stopped` (nevypína nič v `state`). `userInput` ho odstráni.
  - `quietFinish` a `activity` sa riadia `agentProfile`, nie `p.agentMessaging`.
  - Okno správ nemá prepínač. Prázdny stav ukáže `messaging.empty`.
- `main.ts`: `submit` (zdieľaný `createSubmitter`), `write`/`reply` cez `call`, `stopped` pre sidebar.
- Prototyp:
  - z `model.ts` odstráň `Project.agentMessaging`, `Session.role`, ich parsovanie a test „rola session…“ (`normalizeRole` zostáva);
  - zo `sidebar.ts` odstráň položky `messaging.enable`, `disable`, `show` a `role` aj riadok `s.role`;
  - riadok správ ukáž, keď `count(p.id) > 0` alebo projekt má agenta.

- [ ] **Step 4: Over, že prechádzajú**

Run: `npm test` a `npm run lint`
Expected: PASS.

---

### Task 8: Knižnica profilov a UI agentov

**Files:**
- Create: `src/agent-profiles.ts`
- Modify: `src/session-menu.ts` (`openSessionMenu` s položkami agentov)
- Modify: `src/sidebar.ts` (riadky agenta, riadok správ, menu session; odstráň položky prepínača)
- Modify: `src/main.ts` (`createAgent`, zapojenie modulu)
- Modify: `src/i18n.ts`, `src/style.css`

**Interfaces:**
- Consumes: Task 3 (`AgentProfile`, `numberedName`, `profileNameTaken`, `copyProfile`, `deleteProfile`, `normalize*`, `agentToolsState`), Task 6 (`messagingTools`, `agentToolsPossible`), Task 7 (`stopped`, `busy`, `count`).
- Produces:
  - `createAgentProfiles(deps: { getState; modal; confirmBox; save; renderSidebar; toast; providerIcons: Record<Provider, string>; isWindows(): boolean; createAgent(p: Project, profile: AgentProfile, provider: AgentProvider, title: string): void })` vráti `{ openLibrary(p: Project): void; newAgent(p: Project, profileId?: string): void; editProfile(p: Project, profile: AgentProfile | undefined, done?: (saved: AgentProfile) => void): void; assignProfile(s: Session): void }`
  - `openSessionMenu(anchor, defaultProvider, choose, importExisting?, onClose?, agents?: { newAgent(): void; library(): void })`
  - `main.ts`: `createAgent` = `addSession(p, provider)`, potom `background = false`, `agentProfileId`, `title`, `save()`, `select(s.id)`; bez `startRename`
  - sidebar `deps.agents: { newAgent(p); library(p); assign(s); toolsState(s): "restart" | "unavailable" | undefined; role(s): string | undefined; hasAgents(projectId): boolean }`

- [ ] **Step 1: Implementuj `src/agent-profiles.ts` podľa náhľadu**

Zdroj vzhľadu sú dosky náhľadu v `C:\Users\adria\AppData\Local\Temp\claude\s\192910395168\scratchpad\desk-agents\project\` (`Library`, `NewAgent`, `Profile`). Farby nahraď premennými appky (`--panel`, `--line`, `--muted`, `--accent`).

- **Knižnica** (`modal`):
  - karty: ikona providera, meno, `agents.used`/`agents.unused`, rola kurzívou;
  - tlačidlá „Vytvoriť agenta“, „Upraviť“ a `⋯` s položkami Duplikovať a Zmazať;
  - Duplikovať = `copyProfile` do toho istého projektu;
  - Zmazať = `confirmBox` s počtom agentov a potom `deleteProfile`;
  - pod kartami „+ Nový profil“ a „Skopírovať profil z iného projektu…“ (zoznam profilov ostatných projektov, klik = `copyProfile`, potom toast).
- **Editor profilu** (`modal` so `stack: true`):
  - polia meno, rola, pravidlá a predvolený provider (radio);
  - `maxLength` podľa limitov;
  - uloženie je vypnuté pri prázdnom mene alebo role a pri `profileNameTaken`, vtedy sa ukáže `agents.nameTaken`;
  - nový profil dostane `crypto.randomUUID()`;
  - po uložení `save()`, `renderSidebar()` a `done?.(profile)`.
- **Nový agent** (`modal`):
  - zoznam profilov (`role="listbox"`) a na konci `agents.newProfileOption`, ktoré otvorí editor a po uložení vyberie nový profil;
  - náhľad roly a pravidiel s odkazom `agents.editProfile`;
  - provider radio (predvolený z profilu);
  - meno session = `numberedName` podľa titulkov sessions projektu;
  - `agents.foreground` sa ukáže pri Claude, ak je zapnuté `settings.claudeBackground` a beží Windows;
  - „Vytvoriť agenta“ zavolá `createAgent` a zatvorí okno;
  - bez profilov zostane v zozname len „+ Nový profil…“.
- **Profil agenta…** (len claude/codex):
  - pre `s.background` iba text `agents.assignBackground`;
  - inak výber profilov projektu a `agents.assignNone`, pri bežiacej session aj poznámka `agents.assignRestart`;
  - po uložení nastaví alebo zmaže `agentProfileId` a zavolá `save()` a `renderSidebar()`.

- [ ] **Step 2: Sidebar a menu**

- ▾ pri projekte: za providerov oddeľovač, `agents.newAgent` a `agents.library`.
- Menu session: `agents.assign` pre claude/codex.
- Riadky agenta pod názvom:
  - `⇄ <rola>` (trieda `messaging-role`);
  - podľa `toolsState`: `agents.restartHint` alebo `agents.noTools`;
  - potom aktivita z prototypu.
- Riadok `messaging.row` sa ukáže, keď projekt má agenta alebo správy. „■ Zastaviť agentov“ len pri `busy`.

- [ ] **Step 3: Texty (en / sk; cs doplň v rovnakom zmysle)**

Nové kľúče (`{…}` sú parametre):

| Kľúč | en | sk |
|---|---|---|
| `agents.newAgent` | ⇄ New agent… | ⇄ Nový agent… |
| `agents.library` | Agent library… | Knižnica agentov… |
| `agents.libraryTitle` | Agent library · {name} | Knižnica agentov · {name} |
| `agents.libraryNote` | Profiles you create agents from in this project. Project Desk keeps them, not the repository. | Profily, z ktorých v tomto projekte vytváraš agentov. Ukladajú sa v Project Desku, nie v repozitári. |
| `agents.libraryEmpty` | No profiles yet. | Zatiaľ žiadne profily. |
| `agents.used` | {provider} · agents: {n} | {provider} · agenti: {n} |
| `agents.unused` | {provider} · unused | {provider} · nepoužitý |
| `agents.create` | Create agent | Vytvoriť agenta |
| `agents.edit` | Edit | Upraviť |
| `agents.more` | More actions | Ďalšie akcie |
| `agents.duplicate` | Duplicate | Duplikovať |
| `agents.delete` | Delete | Zmazať |
| `agents.deleteTitle` | Delete profile {name}? | Zmazať profil {name}? |
| `agents.deleteText` | Agents using it: {n}. They become classic sessions; running ones lose the messaging tools. | Používa ho agentov: {n}. Stanú sa klasickými sessions a bežiaci stratia nástroje na správy. |
| `agents.newProfile` | + New profile | + Nový profil |
| `agents.newProfileOption` | + New profile… | + Nový profil… |
| `agents.copyFrom` | Copy a profile from another project… | Skopírovať profil z iného projektu… |
| `agents.copyTitle` | Copy a profile into {name} | Skopírovať profil do {name} |
| `agents.copyEmpty` | Other projects have no profiles. | Iné projekty nemajú profily. |
| `agents.copied` | Profile {name} copied. | Profil {name} je skopírovaný. |
| `agents.profileNew` | New profile · {name} | Nový profil · {name} |
| `agents.profileEdit` | Edit profile · {name} | Upraviť profil · {name} |
| `agents.profileNote` | The profile is saved in the project's library and can be used for more agents. | Profil sa uloží do knižnice projektu a dá sa použiť pre ďalších agentov. |
| `agents.name` | Name | Meno |
| `agents.nameTaken` | A profile with this name already exists. | Profil s týmto menom už existuje. |
| `agents.role` | Role · one line | Rola · jeden riadok |
| `agents.roleHint` | Other agents in the project see it when they choose whom to give a task. | Vidia ju ostatní agenti v projekte, keď vyberajú, komu poslať úlohu. |
| `agents.rules` | Rules | Pravidlá |
| `agents.rulesHint` | Only agents with this profile get them, at every start and resume. A change applies from the next start. | Dostane ich len agent s týmto profilom, pri každom spustení aj obnovení. Zmena platí od ďalšieho spustenia. |
| `agents.defaultProvider` | Default provider | Predvolený provider |
| `agents.saveProfile` | Save to library | Uložiť do knižnice |
| `agents.newTitle` | New agent · {name} | Nový agent · {name} |
| `agents.newNote` | The agent gets the messaging tools and other agents in the project see it. | Agent dostane nástroje na správy a ostatní agenti v projekte ho uvidia. |
| `agents.profile` | Profile from the library | Profil z knižnice |
| `agents.roleSeen` | Role · other agents see it | Rola · vidia ju ostatní agenti |
| `agents.rulesOwn` | Rules · only this agent gets them | Pravidlá · dostane ich len tento agent |
| `agents.editProfile` | Edit profile | Upraviť profil |
| `agents.provider` | Provider | Provider |
| `agents.sessionName` | Session name | Meno session |
| `agents.foreground` | A Claude agent runs normally, not in the background, so it can receive messages. | Claude agent sa spustí normálne, nie na pozadí, aby mohol dostávať správy. |
| `agents.assign` | Agent profile… | Profil agenta… |
| `agents.assignTitle` | Agent profile · {name} | Profil agenta · {name} |
| `agents.assignNone` | None (classic session) | Žiadny (klasická session) |
| `agents.assignRestart` | A running session gets the messaging tools after a restart. | Bežiaca session dostane nástroje na správy až po reštarte. |
| `agents.assignBackground` | A Claude session in the background cannot be an agent. Create a new agent instead. | Claude session na pozadí nemôže byť agentom. Namiesto nej vytvor nového agenta. |
| `agents.restartHint` | ↻ restart to get the messaging tools | ↻ reštartuj, aby dostal nástroje na správy |
| `agents.noTools` | no messaging tools (hooks are off or the path is not supported) | bez nástrojov na správy (hooky sú vypnuté alebo cesta nie je podporovaná) |

Zmenené kľúče:

| Kľúč | en | sk |
|---|---|---|
| `messaging.empty` | No messages yet. | Zatiaľ žiadne správy. |
| `messaging.stopHint` | Cancels undelivered messages, interrupts agents working on a task from another agent and blocks new messages until you type in this project | Zruší nedoručené správy, preruší agentov pri úlohe od iného agenta a zablokuje nové správy, kým do projektu nenapíšeš |
| `messaging.stopped` | Agents stopped (interrupted: {n}). Messages resume when you type in this project. | Agenti zastavení (prerušení: {n}). Správy pôjdu znova, keď do projektu napíšeš. |

Odstráň kľúče `messaging.enable`, `disable`, `show`, `off`, `enabledToast`, `role`, `roleTitle`, `roleHint` a `rolePlaceholder`.

- [ ] **Step 4: Over**

Run: `npm test`, `npm run lint` a `npm run build`
Expected: PASS vrátane `i18n.test.ts`.

---

### Task 9: Oznámenie s pravidlami (len ak Task 2 našiel provider v `RULES_NOTICE_PROVIDERS`)

Ak sú oba providery v poriadku, task preskoč a v zhrnutí to uveď.

**Files:**
- Modify: `src/agent-messaging-rules.ts`, `src/agent-messaging.ts`, `src/main.ts`
- Test: `src/agent-messaging.test.ts`

**Interfaces:**
- Consumes: `RULES_NOTICE_PROVIDERS` (Task 2), mechanizmus držania a doručovania z Tasku 7.
- Produces:
  - `rulesNotice(name: string): string` = `[Project Desk] You are the agent "<meno>" in this project. Read your role and rules with the Project Desk read_messages tool.` (meno skrátené ako v `messageNotice`);
  - v brokeri `sessionStarted(id: string): void` (volá ho `terminal-lifecycle` po spustení agenta) a `rulesChanged(profileId: string): void` (volá ho editor profilu).

- [ ] **Step 1: Napíš padajúce testy**

- `rules notice is typed once per start for providers that ignore instructions`: `sessionStarted("b")` → po `statusChanged()` jedno `submit` s `rulesNotice`; druhé `statusChanged()` nič nepridá.
- `rules notice after a rules change waits until the agent is free`.

- [ ] **Step 2: Over, že padajú**

Run: `npm test`
Expected: FAIL.

- [ ] **Step 3: Implementuj**

V pamäti drž `rulesDelivered: Map<sessionId, string>` s textom pravidiel, ktoré agent naposledy dostal. Oznámenie je potrebné, keď sa uložený text líši od aktuálneho (po reštarte appky je mapa prázdna). Doručuje sa rovnakou cestou ako oznámenia správ (`hold`, `submit`, tichý ťah).

- [ ] **Step 4: Over, že prechádzajú**

Run: `npm test`
Expected: PASS.

---

### Task 10: Dokumentácia, upratanie a celé CI

**Files:**
- Modify: `README.md`, `CLAUDE.md` (na mieste, je to hard link s `AGENTS.md`)
- Modify: všetky súbory s `SPIKE`

**Interfaces:**
- Consumes: hotová funkcia z Taskov 3 až 9.

- [ ] **Step 1: Odstráň značky prototypu**

Run: `git grep -n SPIKE`
Expected po úprave: žiadny výsledok. Komentáre prepíš na trvalý popis.

- [ ] **Step 2: README**

Pridaj sekciu „Agents“: knižnica profilov, nový agent, profil existujúcej session (reštart), správy a okno správ, „Zastaviť agentov“, limity, Claude agenti nie na pozadí, Antigravity nie, správy sa neukladajú.

- [ ] **Step 3: `CLAUDE.md`**

- „Where to work“, nový riadok: `src/agent-profiles.ts`: agent library and dialogs; `agent-messaging.ts` / `agent-messaging-rules.ts`: broker and messaging rules; `src-tauri/src/agent_mcp.rs`: per-launch MCP server (`--project-desk-mcp`).
- „Conventions and invariants“, nové pravidlo: `Agent messages live only in frontend memory: never write them to disk or send them to hooks, watchers or phones. Terminals get only the notice with the sender's name; profiles reach an agent only through its own session's MCP server. Agent MCP config is per launch (`--mcp-config` file under the hook directory, Codex `-c`).`
- Over, že `AGENTS.md` má rovnaký obsah: `git diff --no-index --stat CLAUDE.md AGENTS.md` nevypíše nič.

- [ ] **Step 4: Celé CI**

Run postupne: `npm test`, `npm run build`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, `cargo test --manifest-path src-tauri/Cargo.toml`
Expected: všetko PASS, bez varovaní.

- [ ] **Step 5: Commit** (len so súhlasom)

Navrhované správy: `feat(agents): agent profiles per project and messaging between agents` a `docs: agents and the agent library`.

---

### Task 11: Živé overenie s používateľom (`npm run app:dev`, Windows)

Produkčnú appku nechaj bežať. Použi syntetický projekt v scratchpade.

- [ ] **Step 1: Spusti** `npm run app:dev` a pridaj syntetický projekt.
- [ ] **Step 2: Prejdi scenáre zo spec („Naživo“)**
  - profily Implementer (Claude) a Reviewer (Codex) a dvaja agenti;
  - žiadosť, otázka späť a výsledok;
  - pravidlá platia aj po reštarte appky;
  - úloha mimo roly sa odmietne;
  - „Zastaviť agentov“;
  - pozdržanie oznámenia pri písaní;
  - existujúca session s pridaným profilom ukáže „↻ reštartuj“;
  - klasická session nič nedostane;
  - interaktívny Codex sa na nástroje nepýta (doplní Task 2).
- [ ] **Step 3: Zapíš výsledok** do zhrnutia: čo prešlo, čo nie, čo sa neoverilo (macOS a Linux len CI).

---

## Parallel Execution Strategy

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:dispatching-parallel-agents` for parallel phases. Each parallel subagent that edits the repository MUST use `isolation: "worktree"`. Serialize commits back onto `feat/agent-profiles` after each phase.

### Dependency graph

```
Phase 1 (sequential): Task 1
Phase 2 (parallel):   Task 2 | Task 3
Phase 3 (sequential): Task 4 → Task 5
Phase 4 (sequential): Task 6 → Task 7 → Task 8 → Task 9 → Task 10 → Task 11
```

### Phase 1: Vetva
Sekvenčne. Ostatné tasky stoja na vetve `feat/agent-profiles` s preneseným prototypom.
- Task 1: Vetva a prenesenie prototypu

### Phase 2: Overenie a dáta
Paralelne. Task 2 nemení repozitár (len scratchpad a volania CLI). Task 3 mení len `src/model.ts` a `src/model.test.ts`. Medzi nimi nie je závislosť.

| Subagent | Task | Files |
|---|---|---|
| A | Task 2 | `…\scratchpad\mcp-probe\probe.mjs` (new), `probe.json` (new); do plánu len sekcia Výsledok |
| B | Task 3 | `src/model.ts`, `src/model.test.ts` |

**Dispatch block (copy-paste into Claude):**
```
Use superpowers:dispatching-parallel-agents to run Phase 2. Dispatch 2 agents in ONE message:

1. Agent A: Task 2. Isolation: none (works only in the scratchpad, no repository files). Model: standard. Files: scratchpad/mcp-probe/*. Returns the Výsledok values (CLI versions, CLAUDE_ALLOW, CODEX_APPROVAL, INSTRUCTIONS_OK, RULES_NOTICE_PROVIDERS); the coordinator writes them into the plan. Constraints: never write ~/.claude, ~/.codex/config.toml or the repository; run claude/codex with the scratchpad as cwd.
2. Agent B: Task 3. Isolation: worktree. Model: standard. Files: src/model.ts, src/model.test.ts. Constraints: do not touch files outside scope; keep the prototype fields.

After both return: write Agent A's result into Task 2 in the plan, review B's diff and merge its worktree branch into feat/agent-profiles.
```

### Phase 3: Rust
Sekvenčne, hoci súbory sú disjunktné (Task 4: `hooks.rs`, `lib.rs`; Task 5: `agent_mcp.rs`). Dôvody:
- Task 4 potrebuje výsledok Tasku 2 (`CODEX_APPROVAL`).
- Každý worktree by potreboval vlastné `npm ci`, `npm run build` a celý build Tauri v Ruste. Dva súbežné cargo buildy by na tomto počítači zaťažili pamäť viac, než by ušetrili času. Task 5 je malý.
- Task 4: Konfigurácia MCP pri spustení
- Task 5: Inštrukcie MCP servera z appky

### Phase 4: Frontend, dokumentácia, overenie
Sekvenčne. Tasky zdieľajú súbory:
- `src/model.ts`: Task 6 a 7;
- `src/main.ts`: Task 6, 7, 8 a 9;
- `src/sidebar.ts`: Task 7 a 8;
- `src/agent-messaging.ts`: Task 7 a 9.

Každý potrebuje rozhrania predchádzajúceho (`messagingTools` → broker → UI). Task 10 ide cez všetky súbory a Task 11 je živé overenie s používateľom.

### Guardrails
- Spoločné súbory a ich tasky:
  - `src/model.ts` a `src/model.test.ts`: Task 1, 3, 6, 7;
  - `src/main.ts`: Task 1, 6, 7, 8, 9;
  - `src/sidebar.ts`: Task 7, 8;
  - `src/ipc.ts`: Task 1, 6;
  - `src-tauri/src/lib.rs`: Task 4 (aj ARG v `agent_mcp.rs` číta Task 4, mení ho Task 5);
  - `src/i18n.ts`: Task 8.
- Task 2 musí skončiť pred Taskom 4 (`CODEX_APPROVAL`), Taskom 6 (`CLAUDE_ALLOW`) a Taskom 9 (`RULES_NOTICE_PROVIDERS`).
- Lockfile sa nemení (žiadne nové závislosti).
- Žiadne paralelné cargo buildy na tomto počítači.

### Model selection per phase
- Phase 1: lacný model (git a riešenie konfliktov podľa návodu).
- Phase 2: štandardný model (Task 2 vyžaduje úsudok pri čítaní výstupov CLI; Task 3 sú čisté funkcie s testami).
- Phase 3: štandardný model.
- Phase 4: Task 7 a 8 najschopnejší model (broker so súbežnosťou a UI viacerých dialógov), ostatné štandardný.
