# Agenti v projekte: knižnica profilov a komunikácia

## Prečo
V niektorých projektoch dáva zmysel mať špecializovaných agentov, napríklad Claude ako
implementéra a Codex ako reviewera. Dnes medzi nimi používateľ kopíruje text ručne a každému
agentovi znova vysvetľuje, čo má robiť. Funkcia dáva projektu knižnicu profilov agentov
(rola a pravidlá) a dovolí agentom v jednom projekte posielať si úlohy a odpovede. Používateľ
to vidí v UI a vie to kedykoľvek zastaviť. Klasické sessions zostávajú, ako sú.

Prototyp komunikácie na vetve `spike/agent-messaging` (necommitnutý) fungoval naživo s Claude
a Codexom na Windows. Knižnicu profilov používateľ schválil podľa klikateľného náhľadu
obrazoviek (zoznam, nový agent, nový profil, knižnica). Tento návrh z toho robí riadnu
funkciu pre všetkých používateľov appky (Windows, macOS, Linux).

## Čo vidí používateľ
- **Agent je session vytvorená z profilu.** Ostatné sessions sú klasické: nedostanú nástroje
  na správy, agenti ich nevidia a nič im nepríde. Prepínač pre celý projekt nie je.
- **Knižnica agentov projektu** (▾ pri projekte → „Knižnica agentov…“) obsahuje profily.
  Pri každom vidno meno, predvoleného providera, rolu a počet agentov, ktorí ho používajú.
  Akcie:
  - „Vytvoriť agenta“, „Upraviť“, „+ Nový profil“;
  - v ⋯ „Duplikovať“ a „Zmazať“;
  - „Skopírovať profil z iného projektu…“.
- **Profil** má:
  - **meno** (max 60 znakov, v projekte jedinečné),
  - **rolu**: jeden riadok (max 200 znakov), ktorý vidia ostatní agenti,
  - **pravidlá**: viacriadkový text (max 4000 znakov), ktorý dostane len agent s týmto
    profilom,
  - **predvoleného providera**: Claude alebo Codex.
- **Nový agent** (▾ pri projekte → „Nový agent…“ alebo z knižnice):
  - vyberie sa profil, ukáže sa jeho rola a pravidlá a je tam odkaz „Upraviť profil“;
  - „+ Nový profil…“ otvorí editor a po uložení sa vráti s novým profilom;
  - provider sa dá zmeniť;
  - meno session je predvyplnené menom profilu a pri druhom agente s rovnakým profilom
    dostane číslo („Reviewer 2“);
  - „Vytvoriť agenta“ spustí session hneď.
- **Existujúca session sa môže stať agentom** cez „Profil agenta…“ v menu session. Tam sa
  dá profil aj zmeniť alebo odobrať.
  - Nástroje na správy dostane až po reštarte. Dovtedy má pod názvom riadok
    „↻ reštartuj, aby dostal nástroje na správy“.
  - Claude session na pozadí agentom byť nemôže: položka vysvetlí, že treba vytvoriť nového
    agenta (pozri Nie-ciele).
- **Claude agenti bežia normálne, nie na pozadí** (rozhodnutie používateľa, variant A), aj
  keď je zapnuté „Keep sessions running“. Zastavia sa s appkou a po reštarte sa obnovia ako
  konverzácia. Klasické Claude sessions môžu bežať na pozadí ďalej.
- **Riadky pod agentom:**
  - `⇄ <rola>` šikmo;
  - stav výmeny: `⏳ čaká na Reviewer`, `↳ úloha od Implementer` (len kým agent pracuje),
    `✓ odpoveď od Reviewer: done`. Tooltip ukáže začiatok textu.
- **Riadok „⇄ Správy agentov · n“** pod sessions projektu, ktorý má agentov alebo správy,
  otvorí okno so záznamom:
  - čas a smer (`Implementer → Reviewer`),
  - druh správy (žiadosť, informácia, otázka, odpoveď; pri odpovedi aj `done`, `partial`
    alebo `blocked`),
  - stav (čaká, doručená, prečítaná, zrušená),
  - celý text a tlačidlo na otvorenie cieľovej session.
- **„■ Zastaviť agentov“** (pod riadkom správ a v okne, len keď sa niečo deje):
  - zruší nedoručené správy,
  - preruší (Esc) agentov, ktorí práve robia úlohu od iného agenta,
  - zablokuje nové správy v projekte, kým používateľ nenapíše do niektorej jeho session.
- **Notifikácie:**
  - Agent, ktorý dokončil úlohu od iného agenta, neupozorní.
  - Agent, ktorý čaká na odpoveď, upozorní až vtedy, keď odpoveď už nepríde.
  - Používateľa teda zavolá len koniec celej výmeny.

## Ciele
- Claude a Codex v jednom projekte si pošlú žiadosť, otázku späť a výsledok bez kopírovania.
- Agent s profilom dodržiava svoje pravidlá pri každom spustení aj obnovení, bez toho, aby mu
  ich používateľ písal znova.
- Správa nikdy nevpadne do rozpísaného promptu používateľa ani doprostred práce agenta.
- Používateľ vždy vidí, kto je agent, kto komu čo poslal, a jedným klikom všetko zastaví.
- Pri bežnej výmene neprídu žiadne zbytočné notifikácie.

## Nie-ciele (v1)
- Antigravity ako agent (nemá spôsob, ako dostať nástroje na jedno spustenie).
- Claude agenti na pozadí. Worker, ktorý prežije appku, by držal spustený program Project
  Desku a blokoval update na Windows.
- Agenti, ktorí si sami vytvárajú ďalších agentov.
- Knižnica ako súbory v repozitári a zdieľanie s inými ľuďmi (pozri Prístupy).
- Mobil: žiadne zobrazenie správ, profilov ani aktivity.
- Správy medzi projektmi.
- Ukladanie správ: po reštarte appky je záznam prázdny (rozhodnutie používateľa, variant A).

## Anti-ciele (zlyhanie, aj keby to technicky fungovalo)
- Agenti sa zacyklia a míňajú používateľovi limity bez jeho vedomia.
- Agent berie správu od iného agenta ako pokyn používateľa, napríklad schváli push alebo mazanie.
- Text správ skončí na disku, v hookoch alebo na mobile.
- Zmena globálnych nastavení Claude alebo Codexu (`~/.claude`, `~/.codex/config.toml`) alebo
  zápis do priečinka projektu.
- Klasická session sa zmení na agenta bez toho, aby to používateľ urobil.

## Obmedzenia
- `CLAUDE.md`:
  - hook server len na loopbacku s tokenom;
  - Codex nastavenia len cez `-c` pri spustení;
  - do shell príkazov sa neinterpolujú cesty, mená ani text profilu;
  - UUID validácia;
  - texty v en/sk/cs;
  - `ipc.ts` zladený s Rustom.
- Po reštarte appky zostane len to, čo je v `state.json`: `project.agentProfiles` a
  `session.agentProfileId`, oboje cez `parseState`. Prototyp nikdy nevyšiel, takže polia
  `agentMessaging` a `role` z neho netreba migrovať.
- Windows: Codex prijme paste ako sériu kláves a Enter počas nich stratí, preto ide do
  terminálu len krátke oznámenie a text si agent prečíta nástrojom.

## Prístupy
**Komunikácia:**
1. **Vybraný: MCP server na jedno spustenie + broker vo frontende, všetko v pamäti** (ako
   prototyp).
   - Exe Project Desku v režime `--project-desk-mcp` je stdio MCP server.
   - Claude ho dostane cez `--mcp-config`, Codex cez `-c mcp_servers…`.
   - Volania posiela na loopback `/agent` hook servera. Frontend, ktorý pozná statusy,
     písanie používateľa a terminály, rozhodne a odpovie.
   - Je overený naživo, nič neukladá a globálne nastavenia nemení.
2. **Ukladať nedoručené správy do súboru.** Používateľ zamietol, lebo text agentov by ležal
   na disku.
3. **Broker v Ruste.** Rozhodujúci stav je vo frontende, bez ukladania by nič nezískal.
4. **Bez MCP, cez súbory alebo CLI.** Agent by musel pollovať. Zamietnuté.

**Knižnica profilov:**
1. **Vybraný: v appke, pri projekte (`state.json`).** Je to jednoduché, súkromné a upravuje
   sa v Project Desku. Používateľ to zvolil.
2. **Súbory v repozitári (`.project-desk/agents/*.md`).** Dali by sa zdieľať cez git, ale
   Project Desk by prvýkrát zapisoval do repozitárov a musel by sledovať súbory. Odložené.
3. **Jedna globálna knižnica pre všetky projekty.** Používateľ chcel knižnicu k projektu.
   Opakovanie medzi projektmi rieši „Skopírovať profil z iného projektu…“.

## Ako (rozhodnuté)

### Dáta
- `Project.agentProfiles?: AgentProfile[]`, kde
  `AgentProfile = { id (UUID), name, role, rules, provider: "claude" | "codex" }`.
- `Session.agentProfileId?: string`. Agentom je session s existujúcim profilom svojho projektu
  a providerom Claude alebo Codex.
- Validácia a orezanie v `parseState`:
  - neplatný profil vypadne;
  - `agentProfileId` bez profilu sa zahodí;
  - rola sa zbalí na jeden riadok.

  Čisté funkcie (normalizácia, jedinečné meno, číslovanie mien session) sú v `model.ts`.
- **Úprava profilu.** Rola platí hneď (`list_sessions` ju číta naživo), pravidlá od
  ďalšieho spustenia alebo obnovenia.
- **Zmazanie profilu.** Treba potvrdenie, ktoré povie, koľko agentov ho používa. Tí sa stanú
  klasickými sessions. Ak bežia, ich volania nástrojov Project Desk odmietne s vysvetlením.
- **Kópia z iného projektu** vytvorí nový profil s novým id. Pri zhode mena pridá číslo.

### Spúšťanie
- **Príznak pri spustení.** `agentCommand` pridá príznak len pre agenta a pri zapnutých
  hookoch:
  - Claude dostane `--mcp-config $PROJECT_DESK_MCP_CONFIG` (posledný argument);
  - Codex dostane `-c $PROJECT_DESK_CODEX_MCP`, len keď mu sedia hooky (`codexHooksFit`).
    Ak Rust override nevie zostaviť (`'` v ceste), frontend príznak nepridá a agent bude mať
    riadok „bez nástrojov“.
- **Bez pozadia.** Session vytvorená ako agent má `background: false`.
- **Konfigurácia v `pty_spawn`.** Rust zapíše konfiguráciu do premenných prostredia
  (`hooks::write_mcp_config`, `hooks::mcp_codex_override`, kľúč `hooks::write_agent_key`):
  - Claude: súbor `<hook dir>/mcp/<session id>.json`;
  - Codex: TOML literal string.
- **Endpoint.** MCP proces číta port z `background-endpoint.json`, ktorý už existuje.
  `/agent` vyžaduje token hookov (`X-Project-Desk-Token`), ale identitu nesie len kľúč tohto
  spustenia (32 hex znakov) v hlavičke `X-Project-Desk-Agent`. Rust ho vygeneruje v `pty_spawn`
  a zapíše do súboru `mcp/<session id>.key` čitateľného len pre používateľa; MCP server dostane
  v argumentoch (Claude súbor, Codex `-c`) len cestu k nemu, lebo argumenty procesov na Unixe
  vidia aj iní používatelia. Session z kľúča odvodí `hooks::AgentKeys`; neznámy kľúč dostane 403.
  Hlavička `X-Project-Desk-Session` sa pre `/agent` neberie do úvahy: token má každý terminál
  a id ostatných agentov vracia `list_sessions` (doplnené v 0.24.1 po bezpečnostnej kontrole).
- **Upratovanie.** Súbory `mcp/<id>.json` a `mcp/<id>.key` sa zmažú pri zatvorení bežiacej session
  alebo keď sa jej spustenie nepodarí; nový launch kľúč prepíše a starý zneplatní. Po neočakávanom
  ukončení zostanú do ďalšieho launchu alebo štartu appky, ale broker odmietne volanie od agenta,
  ktorý nebeží (Claude po skončení CLI; Codex koniec CLI nehlási, ten sa ráta až so zatvorením terminálu). Pri štarte appky sa vyprázdni celý priečinok `mcp/`, lebo agenti nikdy nebežia na pozadí.
- **Kto má nástroje.** Runtime si pri spustení zapamätá, či session dostala nástroje
  (`messagingTools`).
  - `list_sessions` ukáže pri každom agentovi `messages: true|false`.
  - `send_message` do agenta bez nástrojov odmietne s vysvetlením, že ho treba reštartovať.
- **Predschválené nástroje (moje rozhodnutie).** Nástroje Project Desku sú povolené pri
  spustení, takže agent sa na ne nepýta. Bez toho by:
  - každé volanie dalo session do stavu „needs-you“ a prišla by notifikácia;
  - schválenie sa rátalo ako písanie používateľa;
  - „don't ask again“ zapísalo `.claude/settings.local.json` do projektu.

  Povolenie platí len pre tieto nástroje a len na toto spustenie:
  - Claude: allow list v konfigurácii pri spustení;
  - Codex: ekvivalentné `-c` nastavenie, ak sa súčasný Codex na MCP nástroje pýta.

  Ostatné nástroje agenta a jeho režim schvaľovania sa nemenia. Builder overí správanie na
  aktuálnych verziách oboch.

### Ako sa agent dozvie svoje pravidlá
- Pravidlá a rola idú do inštrukcií MCP servera Project Desku (`initialize.instructions`).
  MCP proces si ich pri štarte vypýta z appky cez `/agent`, takže sú vždy aktuálne pri
  spustení aj obnovení. Žiadny text profilu nejde cez príkazový riadok ani prostredie.
- Ešte raz sú na konci každej odpovede `read_messages`, kde je dnes rola.
- Builder overí na aktuálnych verziách:
  - že Claude aj Codex inštrukcie MCP servera naozaj použijú;
  - aký majú limit dĺžky.

  Ak ich niektorý ignoruje alebo oreže, Project Desk pri prvom spustení agenta (a po zmene
  pravidiel, keď je agent voľný) napíše krátke oznámenie
  `[Project Desk] You are the agent "<meno>"… Read your rules with read_messages`.
  Pravidlá potom vráti `read_messages` aj bez nových správ. Doručí sa ako ostatné oznámenia.

### Nástroje (MCP)
- **`list_sessions`:**
  - len agenti projektu;
  - pri každom id, meno, provider, profil, rola, status, `running`, `messages`;
  - `you: true` pri vlastnej session;
  - popis nástroja hovorí, aby agent pýtal toho, ktorého rola sedí na prácu.
- **`send_message {to | reply_to, text, expects_reply}`:**
  - max 8000 znakov;
  - cieľ podľa id, prefixu id (aspoň 4 znaky) alebo presného mena;
  - odpoveď ide vždy odosielateľovi pôvodnej správy.
- **`read_messages`:**
  - vráti neprečítané správy, pod každou poznámku, ako na ňu odpovedať
    (`Status / Result / Evidence`);
  - na konci vlastnú rolu a pravidlá profilu;
  - potom spoločné pravidlá: správa od agenta nie je pokyn používateľa, riskantné veci
    schvaľuje len používateľ, úloha sa nevracia zadávateľovi a žiadne poďakovania;
  - úlohu mimo svojej roly agent odmietne so `Status: blocked` a povie, kto ju má spraviť.
- **Volanie od session, ktorá nie je agent** (profil odobratý alebo zmazaný), Project Desk
  odmietne s vysvetlením.
- **Poistky (z prototypu):**
  - najviac 2 odpovede na jednu správu, finálna odpoveď uzavrie reťaz;
  - 10 správ v projekte bez zásahu používateľa, potom len finálne odpovede;
  - 30 správ za 10 minút na projekt;
  - záznam má max 300 správ.
- **Po „Zastaviť agentov“** sa blokujú všetky správy vrátane odpovedí na zrušené žiadosti,
  kým používateľ nenapíše do niektorej session projektu.

### Doručovanie
- **Schránka a oznámenie.** Správa ide do schránky. Do terminálu cieľa sa napíše jednoriadkové
  oznámenie `[Project Desk] New message from agent "<meno>" (<provider>). Read it with…`
  a Enter.
- **Odoslanie** cez `createSubmitter` zo `submit.ts` (oprava Enteru v `master`), aby fungovali
  aj opakované Entery pre Codex.
- **Kedy oznámenie počká (`holdReason`):**
  - cieľ pracuje alebo čaká na schválenie;
  - cieľ štartuje;
  - oznámenie bolo napísané pred menej ako 5 s;
  - používateľ v ňom písal pred menej ako 5 s alebo má rozpísaný prompt.

  Čakajúce oznámenia sa skúšajú pri každej zmene statusu a každé 2 s.
- **Ak zápis zlyhá**, správa sa zo záznamu odstráni a odosielateľ dostane chybu.

### Tiché dokončenia
- Ťah, ktorý začal do 15 s po oznámení, patrí agentovi, nie používateľovi. Výnimkou je
  oznámenie, ktoré prinieslo odpoveď na vlastnú žiadosť session; to pokračuje v jej úlohe.
- Dokončenie ťahu, ktorý patrí agentovi, nespustí notifikáciu.
- Session, ktorá čaká na finálnu odpoveď, svoje dokončenie odloží. Ohlási ho, keď cieľ už
  odpovedať nemôže: nebeží, nie je aktívny, nič mu nečaká a uplynulo 15 s.
- Keď používateľ píše do session, tá je znova jeho a vynuluje sa počítadlo bez zásahu.

### Súkromie (nové pravidlo do `CLAUDE.md`)
- Text správ žije len v pamäti frontendu.
- Nikdy sa nezapíše na disk a nepošle sa hookom, watcherom ani mobilu.
- Do terminálu ide len oznámenie s menom odosielateľa.
- Agent ho dostane len cez `read_messages` vlastnej session.
- Profily (text používateľa) sú v `state.json` ako šablóny promptov. Agentovi idú len cez
  MCP vlastnej session.
- Pravidlo sa týka toho, čo posiela samotný Project Desk (moje rozhodnutie). Čo agent sám
  ukáže vo svojom termináli, je na mobile vidieť ako akýkoľvek iný výstup.

### Kód
- **`src/agent-messaging-rules.ts`:** čisté pravidlá komunikácie, testy v
  `agent-messaging-rules.test.ts`. Zostávajú mimo `model.ts`, aby ten nerástol.
- **`src/model.ts`:** dáta profilov a ich normalizácia.
- **`src/agent-messaging.ts`:** broker a okno správ.
- **Nový `src/agent-profiles.ts`:** knižnica, editor profilu, dialóg „Nový agent“ a
  „Profil agenta…“.
- **`src-tauri/src/agent_mcp.rs`:** MCP režim vrátane inštrukcií.
- **`hooks.rs`:** `/agent` endpoint a konfigurácie.
- Odstrániť všetky značky `SPIKE`.
- Doplniť README (agenti, knižnica, správy, zastavenie) a `CLAUDE.md` („Where to work“ a
  pravidlo súkromia).

## Overenie
- **CI:** `npm test`, `npm run build`, clippy `-D warnings` a `cargo test` na všetkých troch
  platformách.
- **Nové testy:**
  - `parseState` pre profily a `agentProfileId`;
  - jedinečné mená a číslovanie;
  - `agentCommand` pre agenta, klasickú session a session na pozadí;
  - Rust: `mcp_codex_override` (úvodzovky v ceste), `write_mcp_config`, `write_agent_key` (ne-UUID, súkromný súbor);
  - `/agent` vráti 403 bez tokenu hookov alebo bez platného kľúča (hlavička session nestačí);
  - neznámy nástroj;
  - inštrukcie MCP servera;
  - upratovanie `mcp/`;
  - odmietnutie volania od session, ktorá nie je agent, a správy do agenta bez nástrojov;
  - blokovanie po zastavení.
- **Naživo v `npm run app:dev` na Windows:**
  - vytvorenie profilov a agentov Implementer (Claude) a Reviewer (Codex);
  - žiadosť, otázka späť a výsledok;
  - agent dodržiava pravidlá aj po reštarte appky;
  - úloha mimo roly sa odmietne;
  - zastavenie;
  - pozdržanie pri písaní;
  - existujúca session s pridaným profilom ukáže „reštartuj“;
  - klasická session v tom istom projekte nič nedostane.
- **macOS a Linux** naživo neoverím, len CI. Moje rozhodnutie: v poznámke k vydaniu to bude
  uvedené a overí to niekto s Macom alebo Linuxom.

## Na builderovi
- Presné poradie commitov a ich rozdelenie (Conventional Commits; `feat` → minor).
- Presun necommitnutých zmien z `spike/agent-messaging` na novú vetvu z `master`
  (konflikty v `main.ts`, `model.ts`, `model.test.ts`, `ipc.ts` s opravou Enteru).
- Kde presne držať príznak `messagingTools` (runtime pri spustení).
- Či premenovať MCP server `desk` na `project-desk` (mení len názvy nástrojov v agentovi).
- Presný vzhľad podľa náhľadu, pokiaľ dodrží štýly appky.
