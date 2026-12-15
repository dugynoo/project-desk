# Poradie a skrývanie sessions z mobilnej stránky – implementačný plán

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Z mobilnej stránky (mobil aj Mac cez Tailscale) ťahať projekty a sessions do nového poradia a skrývať/zobrazovať sessions; zmeny sa uložia do stavu na PC.

**Architecture:** Mobil pošle novú `ClientMsg`, Rust server ju len preposlí desktopu ako Tauri udalosť (ako `rename`), desktop ju aplikuje cez čisté funkcie v `model.ts`, uloží a pošle nový snapshot. Snapshot nesie aj skryté sessions s príznakom `hidden`.

**Tech Stack:** Rust (axum, serde), vanilla TypeScript, Pointer Events, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-15-remote-reorder-hide-design.md`

## Global Constraints

- Pravidlá poradia sú desktopové: `moveProject` (pripnuté hore, presun prevezme `pinned` cieľa), `moveSession` (len v rámci projektu).
- Snapshot ostáva pole po poli, nikdy spread `Session` (žiadne konverzačné dáta).
- UI texty v EN/SK/CS; existujúce kľúče `session.hide`, `session.unhide`, `sidebar.hiddenCount`, `sidebar.collapseHidden` sa použijú znova.
- Ťahá sa len za úchyt `⋮⋮` s `touch-action: none`; podržanie riadku ďalej otvára ponuku, scroll ostáva.
- Udalosti a správy: camelCase na hranici; `src/ipc.ts` musí sedieť s Rust `emit` (kontroluje `src/ipc.test.ts`).

## Review Focus

- Ťahanie na dotyk: úchyt nesmie spustiť podržanie (ponuku) ani klik, ktorý otvorí session.
- Pustenie mimo zoznamu alebo na seba samého: nič sa nepošle.
- Snapshot počas ťahania (príde každých ≤250 ms): nesmie prekresliť zoznam pod prstom; prekreslí sa po pustení.
- Session nemožno pustiť do iného projektu (cieľ hľadá len medzi riadkami toho istého projektu).
- Skrytá session, ktorá začne čakať na teba, sa na desktope sama odkryje (`main.ts:211`) – mobil to len zobrazí.

---

### Task 1: Rust – nové správy a udalosti

**Files:**
- Modify: `src-tauri/src/remote/protocol.rs` (enum `ClientMsg`, testy)
- Modify: `src-tauri/src/remote/server.rs` (enum `RemoteEvent`, `handle` pri `ClientMsg::Rename`, testy)
- Modify: `src-tauri/src/remote/mod.rs` (`events`: emit)

**Interfaces:**
- Produces (JSON od mobilu): `{"type":"moveProject","id","to","after":bool}`, `{"type":"moveSession","id","to","after":bool}`, `{"type":"hide","id","hidden":bool}`.
- Produces (Tauri): `remote-move` `{ kind: "project" | "session", id, to, after }`, `remote-hide` `{ id, hidden }`.
- Rust: `ClientMsg::MoveProject { id: String, to: String, after: bool }`, `ClientMsg::MoveSession { … }`, `ClientMsg::Hide { id: String, hidden: bool }`; `RemoteEvent::Move { kind: &'static str, id: String, to: String, after: bool }`, `RemoteEvent::Hide { id: String, hidden: bool }`.

- [ ] **Step 1: Testy.** V `protocol.rs` test `move_and_hide_parse`: tri JSON vyššie sa deserializujú na zodpovedajúce varianty. V `server.rs` test `move_and_hide_are_forwarded` (vzor `rename_is_trimmed_and_validated`): po `moveProject {id:"p1",to:"p2",after:true}` príde `RemoteEvent::Move { kind: "project", id: "p1", to: "p2", after: true }`, po `moveSession` `kind: "session"`, po `hide {id:"s",hidden:true}` `RemoteEvent::Hide { id: "s", hidden: true }`; `moveProject` s `id == to`, prázdnym ID alebo ID dlhším ako 200 znakov neodošle nič (ďalšia platná správa príde ako prvá udalosť).
- [ ] **Step 2:** `cargo test --manifest-path src-tauri/Cargo.toml remote::` → FAIL (neznáme varianty).
- [ ] **Step 3: Implementácia.** Varianty podľa Interfaces; v `handle` preposlať, neplatné (prázdne, > 200 znakov, `id == to`) ticho ignorovať (`true`). V `mod.rs::events` emitovať `remote-move` a `remote-hide`; doplniť zoznam udalostí v doc komentári nad `RemoteEvent`.
- [ ] **Step 4:** `cargo test --manifest-path src-tauri/Cargo.toml` → PASS.
- [ ] **Step 5: Commit** `feat(remote): forward reorder and hide requests from the phone` (len Rust súbory).

### Task 2: Desktop – stav, snapshot a obsluha udalostí

**Files:**
- Modify: `src/model.ts` (`RemoteSnapshot`, `remoteSnapshot`, `remoteChatSources`, nové funkcie za `renameSession`)
- Modify: `src/model.test.ts` (testy pri `remoteFixture`)
- Modify: `src/ipc.ts` (`Events`)
- Modify: `src/remote-bridge.ts` (listenery vedľa `remote-rename`)

**Interfaces:**
- Consumes: udalosti z Task 1.
- Produces: `RemoteSnapshot.sessions[i].hidden: boolean`; `remoteMove(state: PersistedState, kind: "project" | "session", id: string, to: string, after: boolean): boolean`; `setSessionHidden(state: PersistedState, id: string, hidden: boolean): boolean` (true = stav sa zmenil).

- [ ] **Step 1: Testy** v `model.test.ts`:
  - premenovať `remoteSnapshot omits hidden sessions…` → `remoteSnapshot marks hidden sessions and omits conversation data`: poradie `["s2", "s3", "s1"]`, `s2.hidden === true`, ostatné `false`, kľúče `["canPause","chat","hidden","id","projectId","provider","running","status","title"]`.
  - `remoteChatSources` obsahuje aj `s2`.
  - `remoteMove project follows desktop pin rules`: `remoteMove(state,"project","p1","p2",false)` → `true`, `orderedProjects` = `["p1","p2"]` a `p1.pinned === true`; neznáme ID → `false`.
  - `remoteMove session stays inside its project`: `remoteMove(state,"session","s3","s2",false)` → `true`, poradie v `p2` = `["s3","s2"]`; `remoteMove(state,"session","s1","s2",true)` → `false`.
  - `setSessionHidden`: `("s1", true)` → `true` a `hidden`; znova → `false`; neznáme ID → `false`.
- [ ] **Step 2:** `node --test src/model.test.ts` → FAIL.
- [ ] **Step 3: Implementácia.** `remoteSnapshot` zahrnie skryté s `hidden: s.hidden === true`; `remoteChatSources` bez filtra `hidden`. `remoteMove` použije `moveProject` / `moveSession` a vráti, či sa pole zmenilo (porovnať referenciu – obe vracajú pôvodné pole, keď nič nerobia). `ipc.ts`: `"remote-move": { kind: "project" | "session"; id: string; to: string; after: boolean }`, `"remote-hide": { id: string; hidden: boolean }`. `remote-bridge.ts`: pri `true` `deps.save(); deps.renderSidebar(); publish();` (ako `remote-rename`).
- [ ] **Step 4:** `npm test` → PASS (vrátane `ipc.test.ts`).
- [ ] **Step 5: Commit** `feat(remote): apply reorder and hide from the phone on the desktop`.

### Task 3: Mobilná stránka – ťahanie a skryté sessions

**Files:**
- Create: `src/remote/reorder.ts`, `src/remote/reorder.test.ts`
- Modify: `src/remote/protocol.ts` (`ClientMsg`)
- Modify: `src/remote/main.ts` (`renderList`, `listSignature`, `menuActions`, `handle` pri snapshote)
- Modify: `src/remote/remote.css`
- Modify: `src/i18n.ts` (`remote.reorder`: EN „Drag to reorder“, SK „Potiahni a presuň“, CS „Přetáhni a přesuň“)

**Interfaces:**
- Consumes: `RemoteSnapshot.sessions[i].hidden` (Task 2), správy z Task 1.
- Produces: `dropTarget(rows: { id: string; top: number; bottom: number }[], y: number, dragged: string): { to: string; after: boolean } | null` – riadok pod `y` (nad/pod polovicou → `after`), pri `y` nad prvým/pod posledným krajný riadok; `null`, ak je cieľ samotný `dragged` alebo zoznam prázdny. `reorder<T extends { id: string }>(list: T[], id: string, to: string, after: boolean): T[]` – nové pole, pri neznámom ID pôvodné.

- [ ] **Step 1: Testy** `reorder.test.ts`: tri riadky `a[0,10] b[10,20] c[20,30]`, ťahám `a`: `y=17` → `{to:"b",after:true}`, `y=12` → `{to:"b",after:false}`, `y=-5` (nad prvým = samotné `a`) → `null`; `y=99` → `{to:"c",after:true}`; `y=5` → `null`. `reorder([a,b,c],"a","c",true)` → `[b,c,a]`; `reorder(list,"x","a",false)` je to isté pole.
- [ ] **Step 2:** `node --test src/remote/reorder.test.ts` → FAIL.
- [ ] **Step 3: Implementácia `reorder.ts`**, potom test PASS.
- [ ] **Step 4: UI v `main.ts`:**
  - Úchyt `⋮⋮` (`button.handle`, `aria-label` = `t("remote.reorder")`) v hlavičke projektu a v každom riadku session. `pointerdown` na úchyte: `preventDefault`, `setPointerCapture`, `stopPropagation` (nespustí `onLongPress` ani klik riadku). Ťahanie začne po posune > 4 px; počas neho sa ukazuje čiara (`.drop-line`) podľa `dropTarget` nad riadkami toho istého typu (projekty: hlavičky; sessions: riadky toho istého projektu), pri okraji `listEl` sa zoznam posúva. Po pustení s cieľom: `reorder` na lokálnom `snapshot` (projekty / sessions), `renderList()` a `send({ type: "moveProject" | "moveSession", id, to, after })`.
  - Kým ťahanie beží, `handle("snapshot")` uloží snapshot, ale `renderList()` odloží na koniec ťahania.
  - Skryté: riadok s `hidden` sa ukáže len keď je projekt v `showHidden` (Set v pamäti, nie localStorage) a má triedu `is-hidden`; pod sessions projektu tlačidlo `sidebar.hiddenCount` / `sidebar.collapseHidden` (ako `sidebar.ts:510-516`). `listSignature` zahrnie `hidden` a stav `showHidden`.
  - `menuActions`: položka `👁` `t(s.hidden ? "session.unhide" : "session.hide")` → `send({ type: "hide", id, hidden: !s.hidden })`.
  - Počet pri zbalenom projekte a bodka čakania rátajú aj skryté (čakajúca sa na desktope sama odkryje).
- [ ] **Step 5: CSS:** `.handle` (nenápadný, na hover zvýraznený, `touch-action: none`, min. 32×32 px ťuk), `.drop-line`, `.row.is-hidden` (stlmené), `.hidden-toggle`, `.dragging` (priesvitný ťahaný prvok).
- [ ] **Step 6:** `npm test`, `npm run build` → PASS.
- [ ] **Step 7: Ručne v `npm run app:dev`:** zapnúť vzdialený prístup v dev appke, otvoriť `http://127.0.0.1:<port>/remote.html#t=<token>` v prehliadači (myš) a v móde dotyku (DevTools device): presun projektu, presun session, Skryť/Zobraziť, „Skryté: N“; desktopový sidebar sa zmení rovnako. Podržanie riadku stále otvorí ponuku, scroll ide.
- [ ] **Step 8: Commit** `feat(remote): drag projects and sessions and hide sessions from the phone`.

### Task 4: Záverečná kontrola

- [ ] `npm test`, `npm run build`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, `cargo test --manifest-path src-tauri/Cargo.toml` → všetko PASS.
- [ ] README: v časti o vzdialenom prístupe jedna veta o ťahaní a skrývaní; commit `docs: …`.

---

## Parallel Execution Strategy

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:dispatching-parallel-agents` for parallel phases. Each parallel subagent MUST use `isolation: "worktree"` to prevent file conflicts. Serialize commits back onto the main development branch after each phase.

### Dependency graph

```
Phase 1 (parallel):   Task 1 | Task 2
Phase 2 (sequential): Task 3
Phase 3 (sequential): Task 4
```

### Phase 1 – protokol a desktop
Parallel-safe: súbory sú disjunktné. Task 2 len deklaruje názvy udalostí z Task 1; `src/ipc.test.ts` (Rust `emit` ↔ `ipc.ts`) prejde až po zlúčení oboch, preto ho spustiť po merge.

| Subagent | Task | Files |
|---|---|---|
| A | Task 1 | src-tauri/src/remote/protocol.rs, server.rs, mod.rs |
| B | Task 2 | src/model.ts, src/model.test.ts, src/ipc.ts, src/remote-bridge.ts |

**Dispatch block (copy-paste into Claude):**
```
Use superpowers:dispatching-parallel-agents to run Phase 1. Dispatch 2 agents in ONE message:

1. Agent A — Task 1. Isolation: worktree. Model: standard. Files: src-tauri/src/remote/{protocol,server,mod}.rs. Constraints: do not touch files outside scope.
2. Agent B — Task 2. Isolation: worktree. Model: standard. Files: src/model.ts, src/model.test.ts, src/ipc.ts, src/remote-bridge.ts. Constraints: do not touch files outside scope.

After both return: review diffs, merge worktree branches sequentially, then run npm test (ipc.test.ts needs both).
```

### Phase 2 – mobilná stránka
Sequential. Task 3 potrebuje `RemoteSnapshot.sessions[i].hidden` z Task 2 (typová kontrola) a správy z Task 1.

### Phase 3 – záverečná kontrola
Sequential (Task 4).

### Guardrails
- Task 1 a 2 nezdieľajú súbor; Task 3 zdieľa `src/i18n.ts` s nikým, ale číta typy z `src/model.ts` → až po Phase 1.
- Žiadne nové závislosti, lockfile sa nemení.

### Model selection per phase
- Phase 1: standard (malé, jasne zadané zmeny).
- Phase 2: standard až most capable (UI ťahania myšou aj dotykom vyžaduje úsudok).
