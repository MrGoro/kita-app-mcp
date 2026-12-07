# Integrationsreview und Abnahmestand

Ausgangspunkt war `986c31f`. Dieser Commit enthält den API-Client (`f5dc98b`), seine Korrekturen (`b6c81a8`), den synthetischen MCP-Dateinachweis (`2c613e6`) und den fachlichen Kalenderdienst. Die Eingangsprüfung auf macOS ergab 109 bestandene Tests. Das Review verglich die Implementierung zusätzlich mit dem ursprünglichen Auftrag, dem Tool-Vertrag und den erwarteten Fehlerpfaden.

## Befunde und Korrekturen

| Bereich | Befund | Abnahme nach der Korrektur |
|---|---|---|
| Sitzung nach Prozessabbruch | Die zweite Sperrdatei konnte nach einem Prozessabbruch bestehen bleiben und alle Zugriffe blockieren. | Eine leere SQLite-Schreibtransaktion hält jetzt die Sperre. Der Test beendet einen Besitzerprozess während eines markierten Refreshs, lässt zwei wartende Instanzen nacheinander eintreten und prüft den danach sichtbaren Status `uncertain`. Ein alter Refresh-Token wird dabei nicht erneut gesendet. |
| Login und Kontoprobe | Login und Refresh waren bereits serialisiert. Der Kontocheck konnte eine Rotation vor erfolgreicher Speicherung melden. `--fresh` las außerdem zuerst die möglicherweise beschädigte Sessiondatei. | Der Probe wird die bestätigte Rotation erst nach erfolgreicher Speicherung gemeldet. Die Tests unterscheiden eine gespeicherte Rotation, Refresh ohne Rotation und Weiternutzung ohne Refresh. Eine defekte Session lässt sich mit `--fresh` ersetzen. Die CLI schützt die Eingabe im Pseudoterminal auch bei umgeleiteter Ausgabe und lehnt interaktiven Login aus einer Pipe ab. |
| Fehler und Wartezeiten | Der vorherige Fix bereinigte Upstream-Fehler und respektierte `Retry-After` bei `429`. Ein `503` konnte trotzdem zu früh wiederholt werden. Ein Gateway-Fehler mit `success: false` konnte als definitive Refresh-Ablehnung erscheinen. | Ein `503` hält die Serverwartezeit ein oder gibt sie zurück, wenn sie das lokale Wartebudget überschreitet. Eine unklare Rotation bleibt auch bei einem solchen JSON-Fehler `uncertain`. |
| Pagination | Ein gültiger kurzer Abruf ohne `total` konnte als Ende erscheinen. Wiederholte Zeilen konnten rechnerisch das `total` erreichen. | Ohne `total` braucht es eine leere Seite. Eine wiederholte Seite oder widersprüchliche Zählwerte ergeben Teilabdeckung. |
| Kalender | Ein Fehler auf einer Folgeseite verwarf frühere Treffer desselben Monats. Eine vorzeitig leere Seite und manche wiederholten Seiten konnten vollständig erscheinen. Ein zeitgebundener Termin mit Ende exakt um Mitternacht erschien noch am Folgetag. | Bestätigte Treffer und Seitenstände bleiben erhalten. Zählkonflikte und ausgelassene Einträge mit unlesbarem Start melden Teilabdeckung. Zeitfenster sind halboffen und die Sortierung folgt dem lokalen Kalendertag. Die Abdeckung noch früher beginnender Termine bleibt ausdrücklich unbestätigt. |
| MCP-Dateinachweis | Kleine PDF- und DOCX-Dateien wurden bereits geprüft. Die große Probe verglich die Rohantwort nur anhand ihrer Größe. | Der Prüfbefehl vergleicht den SHA-256 auch in der großen rohen HTTP-Antwort und räumt temporäre Dateien samt Testschlüssel auch bei einem fehlgeschlagenen Start auf. |

Die Session-JSON bleibt lesbar und hat dasselbe Format. Die Sperre wird von `node:sqlite` auf dem vorhandenen Node-LTS bereitgestellt. Dieses Node-Modul hat den Stabilitätsstatus Release Candidate. Der Wechsel führt keine npm-Abhängigkeit ein. Die vorhandenen Prozesse einer älteren Version müssen vor dem Upgrade gestoppt sein. Netzwerkdateisysteme und Zugriffe über mehrere Hosts sind außerhalb des unterstützten Betriebs. [Sitzungsdokumentation](../../packages/client/README.md#sitzungsdatei) · [Node SQLite](https://nodejs.org/api/sqlite.html) · [SQLite-Transaktionen](https://www.sqlite.org/lang_transaction.html)

## Reproduzierbare lokale Abnahme

```sh
npm ci
npm run typecheck
npm test
npm run check:consumer -w kitaplus-client
npm run coverage -w kitaplus-client
npm run verify:originals
npm run verify:originals:large
docker build --platform linux/amd64 --provenance=false --tag kitaplus-mcp:review .
bash scripts/smoke-container.sh kitaplus-mcp:review
```

Mit Node `26.14.0` und npm `12.2.3` waren 115 Tests auf macOS und zusätzlich in `linux/amd64` erfolgreich. Die Client-Suite erreichte 92,85 % Zeilen- und 83,40 % Zweigabdeckung. Der separat installierte Client-Tarball bestand die Consumer-Typprüfung und startete seine Dateisperre und CLI-Hilfe. Das aktuelle `linux/amd64`-Image bestand den Compose-Smoketest als Benutzer `node`. PDF und DOCX kamen über stdio und Streamable HTTP bytegenau an. Beim großen PDF waren es rund 5,82 MiB Originaldaten und 7,76 MiB JSON-RPC-Antwort.

Der Terminaltest verwendet `python3`, die große PDF-Probe `pdfunite` aus Poppler. Die automatisierten Tests und das Containerimage verwenden synthetische Daten. Der lokale MCP-Nachweis prüft Bytes und Antwortgröße am Protokoll.

## Offene Abnahme

- **Elternkonto.** Login, tatsächliche Rotation, der Fortbestand einer bestehenden Browser-Sitzung, Lese- und Rückmeldestatus im Postfach und Kalenderdaten an einer Monatsgrenze bleiben mit dem eigenen Konto zu prüfen. [Lokale Probe](../../packages/client/README.md#live-check) · [Kontoabgleich](01-machbarkeit.md#2-konto-und-lesevertrag)
- **ChatGPT.** Die tatsächliche Nutzung beider Originalformate durch das Modell in Web und mobil ist offen. Der synthetische Testtunnel und die Konto-Verbindung bleiben Teil von P1/I1. [Prüfprotokoll](07-p1-i1-pruefprotokoll.md)
- **Produktiver Adapter.** Die vier MCP-Leseoperationen und die produktive CLI sind geplante Integrationsarbeit. Vorhanden sind der lesende API-Client, der fachliche Kalenderdienst und der synthetische Dateiserver. [Umsetzungsplan](02-erste-version.md)
