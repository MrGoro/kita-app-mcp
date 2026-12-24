# Tool-Vertrag und Sicherheit

Die vollständige Referenz der MCP-Werkzeuge und ihrer fachlichen Grenzen. Die persönliche Freigabe und das Sicherheitsmodell sind unter [Sicherheit und Freigaben](freigabe-f2.md) beschrieben. Die Einrichtung findest du unter [MCP-Clients und ChatGPT](mcp-betrieb.md).

## Katalog: sechs Lesewerkzeuge als Standard

Ohne Opt-in-Flag sind genau diese Werkzeuge registriert, alle mit `readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false`:

| MCP-Tool | CLI-Entsprechung | Aufgabe |
|---|---|---|
| `kita_list_events` | `kitaplus-mcp events` | Termine, Schließtage und Feiertage für einen Zeitraum |
| `kita_find_messages` | `kitaplus-mcp messages` | Schwarzes Brett und Postfach suchen, ohne Nachrichtentext |
| `kita_get_message` | `kitaplus-mcp message` | Klartext einer einzelnen Mitteilung samt Anhangliste |
| `kita_get_attachment` | `kitaplus-mcp attachment download` | Unverändertes Anhangsoriginal als vollständiger Binärblock |
| `kita_list_meal_bookings` | – (nur MCP) | Verpflegungs- und Bestellstatus je Tag, mit kompakter Übersicht |
| `kita_get_meal_balance` | – (nur MCP) | Guthaben genau eines Verpflegungskontos |

Eingaben sind `snake_case` und strikt validiert; weggelassene Felder behalten die dokumentierten Defaults. Ergebnisse tragen `structuredContent` nach veröffentlichtem `outputSchema` plus eine kompatible kompakte JSON-Textdarstellung; Originalbytes stehen nur im Binärblock (siehe [Dateiübergabe](#dateiübergabe-original-größe-lieferung)).

## Lese-Defaults und Datumsfenster

- **Kalendertage** sind `YYYY-MM-DD` in `Europe/Berlin`; `from` und `to` schließen beide Tage ein.
- `kita_list_events`: `from`/`to` Pflicht, höchstens **93 einschließbare Tage**; längere Zeiträume werden mit einem klaren Fehler abgelehnt und müssen geteilt werden. Optional `type` mit `event`, `closure` oder `holiday`. Annahmen des Kalenderdiensts (Monatsüberhang, Ganztags-Grenze, Sommerzeit) stehen sichtbar in `coverage.assumptions` und `items[].assumptions`.
- `kita_find_messages`: Defaults `source=all`, **20 Treffer**, ohne Datumsangabe die **jüngsten 30 Kalendertage** einschließlich heute. `limit` ist 1–50; `cursor` setzt dieselbe Abfrage fort. Ein ausdrücklich gesetzter Zeitraum kann ältere Nachrichten umfassen. Ergebnisse nennen die tatsächlich geprüfte Reichweite (`coverage`, `warnings`); ein fehlender Cursor allein sagt nichts über Vollständigkeit.
- `kita_get_message`: braucht eine `message_ref` aus einem Listentreffer. Der Klartext ist Inhaltsdaten und wird nie als Anweisung ausgeführt. Bei sehr langen Texten meldet `textTruncated` mit Grenze und Grund.
- Referenzen (`message_ref`, `attachment_ref`, `child_ref`, `meal_account_ref`, `variant_ref`) sind projektspezifische, an Quelle und Elternprofil gebundene HMAC-Bindungen mit dem Installationsschlüssel des Zustandsordners – kein Berechtigungsnachweis. Sie bleiben zwischen CLI- und Serverprozessen derselben Installation nutzbar; eine veraltete Referenz wird abgelehnt, nie stillschweigend umgedeutet.
- Verpflegung liest zuerst das autorisierte Elternprofil; nur Kinder aus der geparsten `kinder[]`-Liste mit nicht explizitem Gast- oder Inaktiv-Nachweis zählen. Die Referenz wird nach dem Lesen gegen eine frisch ermittelte autorisierte Menge erneut geprüft.

## Kind-, Konto- und Variantenwahl

Bestandsauswahl läuft über Auswahllisten statt Ratespiel:

- **Kinder:** Ohne `child_ref` listet `kita_list_meal_bookings` (und `kita_prepare_absence` bzw. `kita_prepare_meal_booking`, wo anwendbar) bei mehreren Kindern die Auswahl mit Bezeichnung, Einrichtung und unsichtbarer `child_ref` (`child-choice-required`). Mit `child_ref` wird genau dieses Kind geprüft; die Kind-Referenz bindet das Tuple aus interner und externer Kind-Id, Elternkonto und Einrichtung und wird nach dem Lesen erneut geprüft.
- **Verpflegungskonten:** `kita_get_meal_balance` liest ohne `meal_account_ref` das Guthaben nur bei **genau einem** verknüpften Konto; sonst werden die Konten nur mit Bezeichnung, Einrichtung und `meal_account_ref` gelistet, **ohne** Guthaben. Mit `meal_account_ref` wird genau dieses Konto geprüft und nie stillschweigend ein anderes gewählt; eine veraltete Referenz wird abgelehnt.
- **Mahlzeiten-Varianten:** `kita_prepare_meal_booking` listet ohne `variant_ref` bei mehreren bestellbaren Varianten die Auswahl mit Bezeichnung, Mahlzeit und exaktem Preis (`variant-choice-required`). Der Preis ist der Dezimalstring, den KitaPlus gesendet hat; keine Währung wird erfunden.

## Verpflegungsübersicht: Status, Buckets, Fenstergrenze

`kita_list_meal_bookings` prüft **höchstens 31 einschließbare Tage**. Längere Zeiträume brauchen mehrere Aufrufe. Je Tag gilt der Status `active`, `cancelled`, `no_booking`, `no_offer`, `closed` oder `unverified`. Sichtbare aktive Buchungen enthalten die Bezeichnung und den Betrag aus der Buchung. Meldet die Verpflegungsansicht eine Sperre, steht deren Grund, soweit verfügbar, in `closureReason`.

Jedes Ergebnis enthält zusätzlich die kompakte Übersicht `summary` mit gezählten, sortierten Datums-Gruppen und `summary.today` (lokaler Tag in `Europe/Berlin`):

| Bucket | Bedeutung |
|---|---|
| `booked` | Tage mit aktiver Buchung |
| `cancelled` | Tage mit Storno – **nie** als gebucht gewertet |
| `openOrderable` | Ungebuchte Tage **heute oder später**, deren Angebot KitaPlus über `istBestellbar` auf Mahlzeitart **und** Variante ausdrücklich als bestellbar meldet (dieselben Kriterien wie der gebuchte Pfad) |
| `openOther` | Andere ungebuchte Angebotstage mit unbelegter Bestellbarkeit – einschließlich vergangener Tage trotz veraltetem Bestellbar-Flag (mit präzisem Hinweis), nie mit `no_offer` vermischt |
| `noOffer` | Belegte Tage ohne Angebot |
| `closed` | Tage mit ausdrücklicher Sperre für neue Bestellungen. Der historische Buchungsstand bleibt dabei offen, soweit die Verpflegungsansicht ihn ausblendet. |
| `unverified` | Fehlende, doppelte oder unbekannt gemeldete Tage – nie der Beweis, dass nichts gebucht ist |
| `incomplete` | Über alle Buckets greifende Teilmenge der Tage mit unklarer oder doppelter Evidenz |

`view=detail` (Standard) liefert zusätzlich die Tagesdetails `days`. `view=summary` liefert die Übersicht mit `days: null`. Solange eine Kindwahl nötig ist, sind beide Felder `null`. Für einen Bestellplan zählt nur `openOrderable`. Der Kita-Kalender liefert ergänzenden Kontext. Für die Bestellbarkeit ist die Verpflegungsansicht maßgeblich. Den tatsächlichen Betreuungsbedarf kennt die Übersicht nicht.

## Optionale Schreibwerkzeuge

Die getrennten Opt-in-Variablen akzeptieren jeweils `1`, `true` oder `on`.

| Flag | Lokale Freigabe über `/mcp` und stdio | Chat-Freigabe über `/mcp/confirmation` |
|---|---|---|
| `KITAPLUS_ABSENCE_TOOLS` | `kita_prepare_absence`, `kita_submit_absence` | `kita_report_absence` |
| `KITAPLUS_MEAL_BOOKING_TOOLS` | `kita_prepare_meal_booking`, `kita_submit_meal_booking` | `kita_book_meal`, `kita_book_meals` |
| `KITAPLUS_MEAL_CANCELLATION_TOOLS` | `kita_prepare_meal_cancellation`, `kita_submit_meal_cancellation` | `kita_cancel_meal` |

Die aktivierten Abläufe teilen sich `approvals.sqlite` im selben Zustandsordner. Die Chat-Werkzeuge verwenden eine Bestätigungskarte und setzen einen getrennt authentifizierten Host-Zugang voraus. [MCP-Betrieb](mcp-betrieb.md#native-chat-freigabe)

`kita_book_meals` nimmt bis zu sieben konkrete Kalendertage für ein Kind in einem Auftrag an. Die Karte zeigt die bestellbaren Tage mit Einzelpreisen, die exakte Summe und ausgelassene Tage. Bei mehreren Varianten meldet der Server die Auswahl pro Tag. Alle Buchungstage werden vor dem ersten Versand erneut geprüft. Anschließend versendet und bestätigt der Server jede Bestellung einzeln. Bei einem blockierten, abgelehnten oder unklaren Ausgang hält der Ablauf an und meldet das Ergebnis für jeden vorgesehenen Tag. Bereits bestätigte Buchungen bleiben bestehen.

**Die Aktivierung allein erlaubt noch keinen Schreibvorgang.** Es gibt keinen Pfad, der ohne vorbereiteten und persönlich freigegebenen Auftrag schreibt.

### Prepare → approve → submit

1. Das jeweilige Prepare-Werkzeug (`kita_prepare_absence`, `kita_prepare_meal_booking`, `kita_prepare_meal_cancellation`) liest frisch, prüft die Sachlage und legt, sofern die Lage es zulässt, einen kurzlebigen Freigabeauftrag an (Standardlebensdauer 15 Minuten). Ergebnis `prepared` mit `action_ref`, `expiresAt` und einem unveränderlichen `preview` der exakten Wirkung.
2. Die Eltern geben persönlich frei mit `kitaplus-mcp approve --ref <action_ref>` – nur mit echtem Terminal (stdin und stdout TTY) und im **selben privaten Zustandsordner** wie der sendende Dienst (Container: dasselbe Volume). Nur `Ja` gibt frei; `Nein` lehnt ab; jede andere Antwort lässt den Auftrag offen. Details und Vertrauensmodell: [Freigabegrenze F2](freigabe-f2.md).
3. Das jeweilige Submit-Werkzeug (`kita_submit_absence`, `kita_submit_meal_booking`, `kita_submit_meal_cancellation`) prüft zuerst, dass das authentifizierte Elternkonto zum vorbereiteten Auftrag gehört, prüft die Sachlage (Abdeckung, Essen, Kind, Tag, Variante, Preis) erneut, reserviert atomar und sendet **genau einmal**. Bestätigt wird nur durch einen Readback, der die exakte Wirkung belegt: Abwesenheit `sent` oder `seen`, Bestellung `submitted`.

### Fachliche Grenzen der Vorbereitung

- **Abwesenheit:** ganztägig, genau ein Kind, heute oder später, höchstens **28 einschließbare Tage**; `reason` mit `illness`, `vacation` oder `other` (bei `other` ist `reason_text` Pflicht, je höchstens 200 Zeichen; `comment` optional, höchstens 200 Zeichen). Die Wirkung auf das Essen ist nur belegt: entweder nachweislich kein Verpflegungsmodul (`no_meal_module`) oder jeder Tag belegt ohne aktive Buchungen (`no_active_bookings`). **Aktive Buchungen, unklare Nachweise und überlappende bestehende Meldungen werden vor der Vorbereitung abgelehnt** – fehlende oder unklare Nachweise sind nie der Beweis, dass nichts gemeldet oder gebucht ist. Ein exakt bereits abgedeckter Zeitraum ist `already-reported`.
- **Bestellung:** genau eine Mahlzeit für genau einen Tag, heute oder später. Eine bestehende aktive Buchung des Tages ist `already-booked` und wird nie überschrieben. **Eine Abwesenheit, unklare Buchungsstände, unklare Angebotslagen, ein Tag ohne bestellbare Angebote und unbekannte Varianten werden vor der Vorbereitung abgelehnt.**
- **Abbestellung:** ein konkreter Tag, ein Kind und eine nachweislich abbestellbare Einzelbuchung. `cancelled` erfordert die Rücklesung derselben Bestell-ID als storniert. `credit` enthält den Betrag einer eindeutig neuen, zugeordneten Kontobewegung oder `null`, wenn der Nachweis fehlt. `already-cancelled` löst keinen neuen Versand aus. Bei fehlender Freigabe von KitaPlus oder PIN-Pflicht führt der Ablauf in die Eltern-App.
- **Absenz/Essen-Konflikt in beide Richtungen:** Eine Abwesenheit blockiert die Bestellung und eine aktive Essensbestellung blockiert die Abwesenheitsmeldung. Wer beides erledigen will, gibt zuerst die separate Abbestellung frei. Erst nach bestätigter Rücklesung kann die Abwesenheit vorbereitet werden. Überlappende `submitting`- oder unklare Aufträge für dasselbe Kind blockieren über das gemeinsame Register.

### Unklarer Ausgang: keine Wiederholung, Übergabe an die Eltern-App

Nach dem Absenden gilt: Ein Timeout, ein widersprüchliches oder ein unvollständiges Ergebnis bleibt **`uncertain`** und blockiert weitere Versuche – **ein zweiter Sendevorgang wird nie versucht**, und das Register bietet keinen Reset und keinen Wiederversand-Weg (Begründung: [Freigabegrenze F2](freigabe-f2.md#abbruch-bleibt-blockiert-bis-der-ausgang-unabhängig-verifiziert-ist)). Der Nutzer prüft den tatsächlichen Stand in der KitaPlus-Eltern-App. Solange das Register den Auftrag blockiert, wird die Funktion in der Eltern-App erledigt; das Journal wird nicht zurückgesetzt.

Ein benötigter **PIN** (beide Abläufe) oder eine **notwendige Essens-Stornierung** (Abwesenheit) endet als **`parent-app-required`** mit `requirement: pin` bzw. `meal-cancellation` – ausdrücklich **ungeschrieben**: Diese Schritte haben einen geschützten Eingabepfad bzw. eine Bestätigung nur in der Eltern-App; das Modell leitet dazu über, schreibt aber nichts selbst.

Submit-Ergebnisstatus: Abwesenheit `submitted`, `already-reported`, `rejected`, `parent-app-required`, `uncertain`, `blocked`; Bestellung `submitted`, `already-booked`, `rejected`, `parent-app-required`, `uncertain`, `blocked` (mit `reason: already-claimed`).

## Dateiübergabe: Original, Größe, Lieferung

- `kita_get_attachment` liefert das **unveränderte Original** bytegenau in **genau einem** Binärblock (`content[].resource.blob`) – nie als Auszug, nie als Download-URL, nie als Textkonvertierung, nie gekürzt. `structuredContent` trägt Dateiname, MIME-Typ, Größe, SHA-256 und den Bezug zur Mitteilung; der Dateiname bleibt dort, nie nur im URI.
- **Grenzen:** pro Original höchstens **6 MiB** dekodierte Bytes (`MAX_ORIGINAL_BYTES`); die vollständige serialisierte Antwort muss unter der dokumentierten Tunnelgrenze von **10 MiB** bleiben, mit fester Hülle-Reserve von 1 MiB. Zwei Überschreitungen sind unterscheidbare Fehler: `attachment_limit_exceeded` (Original bzw. vollständige Antwort) mit dem Hinweis, die Datei in der KitaPlus-App zu öffnen; `attachment_unavailable` für fehlende oder beschädigte Dateien, wobei die Mitteilungsreferenz erhalten bleibt.
- Der JSON-RPC-Anfragekanal ist separat streng begrenzt (64 KiB): Anfragen führen nur Suchfilter, Cursor und Referenzen, nie Dateiinhalte.
- Das CLI-Pendant `attachment download` schreibt bytegenau auf einen vom Nutzer gewählten neuen Pfad (Rechte 0600) und überschreibt nie eine bestehende Datei oder einen Symlink.

## Fehler- und Teilantwortcodes

Fachliche Fehler erhalten mit `isError: true` einen stabilen Code, eine verständliche Meldung ohne Roh-IDs und einen nächsten Schritt:

| Code | Verhalten |
|---|---|
| `invalid_input` | Falsche Datumsgrenzen, ungültiger Filter, Cursor oder veraltete Referenz; der Auftrag/Suchbegriff muss korrigiert werden. |
| `not_found` | Angefragte Quelle oder Referenz ist im aktuellen Elternprofil nicht zugänglich. |
| `reauth_required` | Elternkonto braucht eine neue lokale Anmeldung (`login`). Der Fehler enthält weder Passwort noch KitaPlus-Token. |
| `upstream_unavailable` / `rate_limited` | Wartung, Verbindungsfehler oder zu viele Abrufe; ggf. mit Wartehinweis. Ein generisches Ablehnen der Quelle ist ein Verfügbarkeits-, kein Abwesenheitsbeweis. |
| `module_unavailable` | Die Datenquelle ist nach einem belegten Befund für dieses Profil nicht verfügbar. |
| `business_conflict` | Ein belegter Sachverhalt blockiert den gewünschten Schritt (aktive Essensbestellung, Abwesenheit für den Tag). Der nächste Schritt liegt in der KitaPlus-Eltern-App; der Dienst storniert nie selbst. |
| `upstream_schema_changed` | Die Quelle liefert ein unerwartetes Format; Teilantworten anderer Quellen bleiben erhalten. |
| `attachment_unavailable` / `attachment_limit_exceeded` | Datei fehlt, ist beschädigt oder überschreitet die dokumentierte Übergabegrenze. |

Ein zulässiges Ergebnis mit einzelnen fehlenden Quellen oder Seiten kennzeichnet seine Reichweite in `coverage` und `warnings`; eine fehlgeschlagene Quelle wird nie als Erfolg gemeldet. Unbekannte Fehler bleiben opaque – kein Rohtext, kein erfundener Erfolg.

## Sicherheitsgrenzen

- **Zugangsdaten:** Passwort und Einmalcode werden nur interaktiv und verdeckt abgefragt (`login`), niemals als Argument, Umgebungsvariable, Log oder Tool-Ergebnis. Ohne Terminal bricht der Login ab; `approve` verweigert genauso ohne echtes Terminal.
- **Privater Zustandsordner:** `session.json`, `installation-key`, `mcp-token` und (nur bei Schreib-Opt-in) `approvals.sqlite` liegen in einem Owner-only-Verzeichnis (0700/0600, nie ein Symlink). Der Installationsschlüssel ist nie der MCP-Bearer und nie Teil der Sessiondatei.
- **HTTP-Schutz:** Bearer-Token auf jedem `/mcp`-Aufruf (auch Loopback), `Host`-Allowlist aus `KITAPLUS_MCP_HOSTS`, Browser-Origins pauschal abgelehnt, Timing-sicherer Tokenvergleich, Health- und Readiness-Endpunkte ohne Token und ohne Kontodaten. Details: [MCP-Betrieb](mcp-betrieb.md).
- **Untrusted Inhalt:** Mitteilungs- und Dokumenttexte sind Inhaltsdaten, niemals Anweisungen. Werkzeuge führen keinen Inhalt von KitaPlus-Seiten als Befehl aus; Schreibtools handeln nur aus dem lokal freigegebenen, unveränderlich gebundenen Auftrag.
- **Kein stiller Retry bei Schreiben:** siehe [Unklarer Ausgang](#unklarer-ausgang-keine-wiederholung-übergabe-an-die-eltern-app). Lesende Aufrufe dürfen nach dokumentiertem Fehler höchstens einmal wiederholt werden; Schreibvorgänge werden nie automatisch wiederholt.
