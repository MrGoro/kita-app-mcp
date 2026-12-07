# kitaplus-client

Eigenständiger TypeScript-Client für die belegten Lese-Aufrufe der KitaPlus-Eltern-App.
Er deckt Anmeldung, 2FA-Fortsetzung, Sitzungserneuerung, Kalender, Schwarzes Brett,
persönliches Postfach, Einrichtungen/Kinder und beide Original-Downloads ab.

Der Client ist bewusst **read-only**. Fachliche Schreibzugriffe, MCP-Tools, Suche über
mehrere Quellen und Verpflegungsdaten gehören in die aufrufende Schicht bzw. in Folgeaufträge.

## Verwendung

```ts
import {
  FileSessionStore,
  KitaPlusClient,
  ReauthRequiredError,
} from "kitaplus-client";

const client = new KitaPlusClient({
  sessionStore: new FileSessionStore(
    `${process.env.HOME}/.local/state/kitaplus/session.json`,
  ),
  locale: "de",
});

const challenge = await client.login({
  username: "eltern@example.de",
  password: "…",
});

if (challenge.status === "two-factor-required") {
  // challenge.challenge.method ist "totp", "email-code" oder "unknown".
  await client.completeTwoFactor({
    username: "eltern@example.de",
    password: "…",
    authCode: "123456",
  });
}

try {
  const month = await client.getCalendarMonth(2026, 12);
  const board = await client.getBoardPosts({ maxPages: 20 });
  const inbox = await client.getInboxMessages({ maxPages: 20 });
  const family = await client.getFacilitiesAndChildren();
  const account = await client.getAccountId();

  const attachment = board.items[0]?.attachments[0];
  if (attachment) {
    const download = await client.downloadAttachment("board", attachment.id);
    // download.bytes sind die unveränderten Originalbytes, download.sha256 die Prüfsumme.
  }
} catch (error) {
  if (error instanceof ReauthRequiredError) {
    // Passwort erneut erfragen und client.login(...) aufrufen.
  }
  throw error;
}
```

`packages/client/examples/consumer.ts` ist ein vollständig typgeprüftes Beispiel aus
Sicht eines externen Aufrufers.

## Öffentliche Operationen

### Sitzung und Anmeldung

| Operation | Eingabe | Ergebnis / Bedeutung |
|---|---|---|
| `login(credentials)` | `username`, `password`, optional `authCode`, `rememberMe`, `locale` | `{ status: "authenticated", session }` oder `{ status: "two-factor-required", challenge }`. Ohne Code wird eine 2FA-Challenge zurückgegeben; mit Code wird die Anmeldung fortgesetzt. |
| `completeTwoFactor(credentials)` | wie `login`, `authCode` verpflichtend | Wie `login`; der Einmalcode wird nicht gespeichert. |
| `getSessionInfo()` | – | Sicherer Status ohne Tokens: `missing`, `active`, `needs-refresh`, `expired`, `refresh-rejected`, `uncertain`. |
| `clearSession()` | – | Entfernt die lokale Sitzung. Es wird kein undokumentierter Logout gesendet. |

Die Bibliothek speichert weder Passwort noch Einmalcode. Ein Login wird nie automatisch
wiederholt. Ein abgewiesener oder unklarer Refresh führt zu `ReauthRequiredError` bzw.
`SessionStateUncertainError`; veraltete Refresh-Tokens werden nicht blind erneut gesendet.

### Kalender

| Operation | Eingabe | Ergebnis |
|---|---|---|
| `getCalendarPage(year, month, options)` | `page`, `start`, `limit`, `openEnd` | `PageResult<CalendarEntry>` mit `items`, `page` und `source`. |
| `getCalendarMonth(year, month, options)` | zusätzlich `maxPages` | `CalendarMonthResult` mit `items`, `pages`, `total`, `complete`, `truncated`, `year`, `month`, `source`. Dedupliziert über `facilityId` + Kalender-ID. |

`CalendarEntry.startsAt`/`endsAt` sind die rohen KitaPlus-Zeitstempel ohne Zeitzonenumrechnung.
`isClosureDay` und `isHoliday` bleiben `null`, wenn KitaPlus die Angabe nicht liefert.

### Schwarzes Brett und Postfach

| Operation | Ergebnis |
|---|---|
| `getBoardPage(options)` | `PageResult<BoardPost>` |
| `getBoardPosts(options)` | `CollectionResult<BoardPost>` über alle Seiten, dedupliziert nach ID |
| `getInboxPage(options)` | `PageResult<InboxItem>` |
| `getInboxMessages(options)` | `CollectionResult<InboxItem>` über alle Seiten, dedupliziert nach ID |

`InboxItem.message` ist die verschachtelte `nachricht`; `followUps` ist die Kette aus
`unterNachrichtToEmpfaengerList`. Anhänge erscheinen als `AttachmentRef` mit eigener ID,
Name, Endung, MIME-Typ und `isAvailable`.

Paginierung: `PageInfo.hasMore` ist `true` (weitere Seite belegt), `false` (Ende erreicht)
oder `null` (Upstream hat die Gesamtzahl nicht geliefert). `nextStart` ist der Cursor für
die nächste Anfrage. `CollectionResult.complete` ist `true` (Ende belegt), `false`
(durch `maxPages` begrenzt oder unvollständig) oder `null` (keine Seite gelesen).

### Einrichtungen und Kinder

| Operation | Ergebnis |
|---|---|
| `getFacilitiesAndChildren()` | `children`, `facilities`, `parentAccounts`, `groups`, `projectGroups` und `source`. |
| `getAccountId()` | Stabile Konto-ID aus `/benutzer/get_own` plus Rohdaten und Quelle. |

Kinder werden mit `facilityId`, `parentAccountId`, Gruppen- und Projektgruppennamen sowie
der zugehörigen Einrichtung geliefert. Fehlende optionale Angaben bleiben `null`; die
Rohobjekte stehen zusätzlich in `raw`, damit unbekannte Felder nicht verloren gehen.

### Originaldateien

```ts
const download = await client.downloadAttachment("board", 101);
// oder: client.downloadAttachment("inbox", 201, { maxBytes: 5 * 1024 * 1024 })
```

Rückgabe: `source`, `attachmentId`, `filename`, `mimeType`, `size`, `sha256`, `bytes`,
`sourceInfo`. Die Bytes werden erst nach erfolgreicher Prüfung von Base64, Dateiname,
MIME-Typ und Größe zurückgegeben; bei Fehlern gelangen keine Teilbytes zum Aufrufer.
Die Endpunkte sind `/orga_nachrichten/get_file?orgAnhangId=…` und
`/nachrichten/get_file?anhangId=…`.

## Fehler

Alle Fehler erben von `KitaPlusError` und tragen einen stabilen `code`:

- `config`, `transport`, `timeout`, `response-too-large`, `unexpected-response`
- `upstream-rejected`, `upstream-unavailable`, `rate-limited`, `maintenance`
- `login-rejected`, `two-factor-rejected`, `reauth-required`, `session-uncertain`
- `session-store`, `attachment-unavailable`, `attachment-invalid`, `attachment-too-large`

`reauth-required` enthält `reason` (`missing-session`, `refresh-rejected`,
`refresh-expired`, `access-denied`). `session-uncertain` enthält `reason`
(`transport`, `unexpected-response`, `server-error`, `interrupted`).

Öffentliche Fehler enthalten feste Meldungen und geprüfte Diagnosewerte, keine freien
Upstream-Texte, Rohantworten oder ursprünglichen Fehlerobjekte als `cause`.

## Transport und Wiederholungen

- `FetchTransport` folgt keinen Redirects. `Authorization`- und Request-Daten werden
  dadurch nicht an ein Weiterleitungsziel gesendet.
- Zugangsdaten gehen nur an `https://eappbroker.kitaplus.de` oder – ausschließlich für
  synthetische Tests – an einen Loopback-HTTP-Ursprung (`localhost`, `127.0.0.1`, `::1`).
- GET-Aufrufe werden bei `429`, `5xx` und Transportfehlern höchstens zweimal wiederholt
  (einstellbar über `retries`). Login und Refresh werden nie wiederholt.
- `Retry-After` bleibt unverändert erhalten. Übersteigt die Wartezeit `maxDelayMs`,
  wird sofort ein `RateLimitedError` zurückgegeben statt zu früh erneut abzurufen.
- Standardgrenzen: 30 s pro Anfrage, 4 MiB JSON-Antwort, 25 MiB Anhang,
  60 s Refresh-Vorlauf.

## Sitzungsdatei

`FileSessionStore` ist für macOS und Linux gedacht:

- expliziter privater Pfad, Datei wird mit `0600` angelegt und bei Bedarf nachgezogen;
- atomarer Schreibvorgang über eine temporäre Datei im selben Verzeichnis, `fsync` und
  `rename`; ein Abbruch hinterlässt keine halb geschriebene Datei;
- prozessübergreifende Sperre im privaten Verzeichnis `<session>.lock.d`. Eine
  SQLite-Transaktion ohne Datensätze hält die Sperre während Login und Refresh samt
  Lesen und Schreiben. Die Tokens bleiben in der JSON-Datei;
- Symlinks, fremde Eigentümer und ungültiges JSON werden mit `SessionStoreError`
  abgewiesen;
- ein `in-progress`-Marker nach einem abgebrochenen Refresh wird beim nächsten Lesen als
  `uncertain` sichtbar gemacht.

Die Sperre verwendet das in Node enthaltene SQLite-Modul und funktioniert auf lokalen
Dateisystemen unter macOS und Linux. Ein Prozessabbruch gibt die Sperre frei. Das
Wartezeitlimit beendet nur den wartenden Zugriff. Das Sperrverzeichnis muss bestehen
bleiben, solange irgendein Prozess die Session nutzt. Für Docker ist ein privates
lokales Volume vorgesehen. Netzwerkdateisysteme und Zugriffe über mehrere Hosts sind
außerhalb des unterstützten Betriebs. Beim Wechsel von einem alten Entwicklungsstand
mit `.lock` und `.break` zuerst alle alten Prozesse stoppen. Die vorhandene JSON-Datei
kann weiterverwendet werden. [SQLite-Transaktionen](https://www.sqlite.org/lang_transaction.html)

`MemorySessionStore` ist für Tests und kurzlebige Prozesse gedacht.

## Live-Check

Der Live-Check ist vom automatischen Test getrennt und wird nur nach ausdrücklichem Start
ausgeführt. Er fragt E-Mail, Passwort und ggf. den Einmalcode im lokalen Terminal ab;
Passwort und Code werden nicht angezeigt und nicht gespeichert. Die Ausgabe besteht nur
aus Statuszeilen und einem bereinigten Fehlercode. `terminal-required` bedeutet, dass
für die Anmeldung ein Terminal an der Standardeingabe fehlt.

```bash
# im Repository
npm run build --workspace kitaplus-client
node packages/client/dist/live-check.js

# oder als installiertes Paket
kitaplus-live-check
```

Optionen:

```text
--session <datei>            privater Sitzungspfad
--fresh                      gespeicherte Sitzung ignorieren
--session-only               nur eine vorhandene Sitzung prüfen, keine Eingabe
--save-attachments <ordner>  die beiden geprüften Originale privat ablegen
--calendar <YYYY-MM>         Monat in Europe/Berlin, z. B. für Monatswechsel
--base-url <ursprung>        nur Loopback, für synthetische Tests
```

Standardpfad außerhalb des Repositorys:

- macOS: `~/Library/Application Support/kitaplus/session.json`
- Linux: `$XDG_STATE_HOME/kitaplus/session.json` oder
  `~/.local/state/kitaplus/session.json`
- alternativ `KITAPLUS_SESSION_FILE`

Der Check prüft Anmeldung, Konto, Kinderliste, aktuellen Kalendermonat, Brett, Postfach
und je einen vorhandenen Anhang aus beiden Quellen. Fehlt ein Bereich im Konto, wird er
als nicht live prüfbar vermerkt. Den echten Abgleich mit der PWA und dem eigenen Konto
führt der Nutzer selbst durch; der Live-Check ersetzt diesen Abgleich nicht. Vergleiche
Kalender an der Monatsgrenze mit zwei Aufrufen `--calendar 2026-12` und `--calendar
2027-01`, anschließend Brett, Postfach, Lesestatus und Rückmeldungen lokal mit der PWA.
Prüfe verfügbare gespeicherte Originale lokal; das Zielverzeichnis muss privat sein,
Dateien werden exklusiv erstellt. Die Statusausgabe unterscheidet unvollständige Abrufe,
fehlende Prüffälle und Fehler. Ein Refresh wird nur bei beobachteter Rotation gemeldet;
ein Zugriff ohne Refresh ist ebenfalls möglich. Beobachte eine bereits angemeldete
Browser-PWA vor und nach dem CLI-Lauf durch erneutes Laden und einen Lesezugriff, um eine
mögliche Verdrängung der Sitzung zu erkennen. Teile nur Status und bereinigte Fehlercodes.

## Tests und Coverage

```bash
npm ci
npm run typecheck
npm test
npm run check:consumer --workspace kitaplus-client

# nur der Client, inklusive Coverage
npm run coverage --workspace kitaplus-client
```

Der Terminaltest benötigt `python3` und ein PTY auf macOS oder Linux.
Die Tests laufen vollständig gegen einen synthetischen HTTP-Upstream bzw. einen
injizierten Transport. Sie benötigen kein echtes Konto und keine echten Elternbriefe.
Abgedeckt sind unter anderem Login/2FA, parallele und prozessübergreifende
Tokenrotation, abgewiesene und unklare Refreshes, Wartung, `429`, Timeout,
Weiterleitungen, Paginierung, Monatsgrenzen, Schließtage/Feiertage, zwei
Kindzuordnungen, unbekannte Felder, typisierte Fehler, Bytevergleich/SHA-256 für beide
Download-Endpunkte und der Live-Check gegen denselben Fake-Upstream.

## Noch offen

- Passkeys und andere nicht belegte Anmeldeverfahren.
- Fachliche Schreibzugriffe (z. B. Nachrichten bestätigen/antworten).
- Verpflegung, Bestellungen und Abwesenheiten (separater Folgeauftrag).
- Der autorisierte Abgleich mit dem persönlichen Elternkonto und der PWA ist ein
  separater Nachweis des Nutzers.
- Ob ein Konto eine andere Sitzung verdrängt, ist nicht belegt und wird nicht simuliert.
