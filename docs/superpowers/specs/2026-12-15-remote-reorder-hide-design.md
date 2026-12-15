# Poradie a skrývanie sessions z mobilnej stránky

## Prečo
Adria ovláda Project Desk cez Tailscale aj z Macu (široké rozloženie mobilnej stránky) a chce
si tam robiť poriadok v sessions ako v ľavom paneli desktopu. Zmeny patria do stavu na PC, takže
platia všade (ako premenovanie z mobilu).

## Čo
- **Ťahanie projektov** za úchyt `⋮⋮` v hlavičke projektu. Pravidlá ako na desktope (`moveProject`):
  pripnuté ostávajú hore, presun medzi pripnuté prevezme stav cieľa.
- **Ťahanie sessions** v rámci projektu za úchyt `⋮⋮` v riadku (`moveSession`; medzi projektmi nie, ako na desktope).
- **Skryť / Zobraziť** v ponuke session (⋯, podržanie, pravý klik). Skryté sessions mobil dostane
  s príznakom `hidden`; pod projektom je „Skryté: N“, ktoré ich rozbalí na ich mieste („Zbaliť skryté“ zbalí),
  ako na desktope. Skrytú session vie mobil otvoriť ako ktorúkoľvek inú, aj chat.
- Funguje myšou aj prstom. Úchyt má `touch-action: none`, takže ťahanie sa nebije so scrollovaním
  ani s podržaním (ponuka). Pri ťahaní je vidieť čiaru, kam sa položka pustí; pri kraji zoznamu sa posúva.

## Nie
- Zbalenie projektov ostáva len v telefóne (ako dnes); rozbalenie skrytých sa nepamätá.
- Žiadne pripínanie projektov ani presun session do iného projektu z mobilu.

## Prístupy
- **A – ťahanie (zvolené):** ako na desktope, pohodlné myšou na Macu, na mobile cez úchyt.
- B – „Posunúť hore/dole“ v ponuke: jednoduché, ale pri viacerých projektoch veľa klikania. Zamietnuté.

## Ako
- Protokol (`src/remote/protocol.ts` ↔ `src-tauri/src/remote/protocol.rs`): nové `ClientMsg`
  `moveProject { id, to, after }`, `moveSession { id, to, after }`, `hide { id, hidden }`.
  Server ich len overí (dĺžka ID ako pri iných správach) a pošle desktopu ako udalosti
  `remote-move { kind: "project" | "session", id, to, after }` a `remote-hide { id, hidden }` (`src/ipc.ts`).
- Desktop (`src/remote-bridge.ts`) použije `moveProject` / `moveSession` / `hidden` z `model.ts`, uloží,
  prekreslí sidebar a pošle nový snapshot.
- `remoteSnapshot` posiela aj skryté sessions s `hidden: true`; `remoteChatSources` ich už nevynecháva.
- Mobil po pustení hneď preusporiada svoj zoznam (bez čakania na snapshot); ďalší snapshot ho potvrdí.

## Necháva sa na implementáciu
Vzhľad úchytu a čiary, prah pohybu pre začatie ťahania, rýchlosť posunu pri kraji.

## Overenie
Rust testy nových správ a udalostí, `model.test.ts` pre snapshot so skrytými; ručne na Macu (myš)
a na iPhone (prst) v appke na ploche.
