# Umsetzung und unabhängiges Review

Jedes Arbeitspaket aus dem [Umsetzungsplan](02-erste-version.md) kann als eigener Auftrag und Review-Diff bearbeitet werden. Infrastruktur-Schritte haben eigene Nachweise und werden nach [Infrastrukturplan](03-infrastruktur.md) ausgeführt.

## Übergabe je Paket

Die implementierende KI erhält die Paket-ID, den Planabschnitt, die relevanten API-/Tool-Verträge, vorhandene Befunde und den Start-Commit. Als Ergebnis nennt sie den Diff, die ausgeführten Prüfkommandos mit Ergebnis und die noch offenen Prüfungen. Bei externen Befunden unterscheidet sie synthetische Tests und echte Zieloberflächen. Ein erwarteter Web- oder Mobiltest wird erst nach beobachtetem Ergebnis als bestanden geführt.

Die reviewende KI liest das Paket und den Diff unabhängig. Sie kontrolliert die Abnahmekriterien, führt die passenden lokalen Prüfungen aus und meldet konkrete Fehler mit Schweregrad und Dateistelle. Fehlende Live-Evidenz wird getrennt von nachgewiesenen Fehlern erfasst. Wenn ein Befund den Vertrag ändert, wird der Vertrag nachvollziehbar aktualisiert und nur das betroffene Paket neu geprüft.

Beim API-Client vergleicht der Review die synthetischen Test-Requests mit den in der API-Referenz belegten Aufrufen. Er prüft in einem sauberen Checkout des Kandidaten insbesondere öffentliche Paket-Exports, Konkurrenz über Prozessgrenzen, die Fehlerpfade der Sessionrotation und bytegetreue Anhänge. Korrigierte Fehler werden mit einem reproduzierbaren Test am neuen Kandidaten geprüft. Der echte Kontoabgleich folgt durch den Nutzer. [Testmatrix und Live-Abgleich](05-api-client.md#testmatrix-für-die-abnahme)

## Prüffälle je Schnittstelle

| Fall | Beleg oder Erwartung | Paket |
|---|---|---|
| Rotation bei parallelen Leseaufrufen | Test-Upstream sieht genau einen Refresh. Nach Neustart ist der zuletzt akzeptierte Zustand nutzbar. | P2 |
| Auth, Rate-Limit und Schemawechsel | Loginfehler, Wartung, `429` und unbekannte Antwortform sind unterscheidbar. Diagnoseausgabe enthält keine Zugangsdaten. | P2–P4 |
| Kalendergrenze | Ganztägiger Schließtag, Feiertag, mehrtägiger Termin über Monatswechsel und Termin mit lokaler Uhrzeit stimmen nach Normalisierung und beim PWA-Abgleich. | P3 |
| Listenvollständigkeit | Ein Cursor setzt dieselbe Abfrage fort. Leere und teilweise verfügbare Quellen bleiben unterscheidbar. Wiederholte Einträge erzeugen keine Duplikate. | P3–P4 |
| Nachrichtensuche über beide Quellen | Treffer im Titel und im Anhangsnamen auf einer Folgeseite, stabile Fortsetzung und unterscheidbare Abdeckung der Quellen. Bei einem Begriff, der nur im Dokument vorkommt, benennt die Stichwortsuche die tatsächlich geprüften Felder. | P3–P4 |
| Toolauswahl im Chat | Synthetische Elternfragen in frischen Chats ohne Nennung von Toolnamen. Pro Fall passende Aufrufe, ausgewähltes Original, Quellenbeleg und Umgang mit Lücken beurteilen. [Fälle für das Modell-Review](../mcp-design.md#umsetzung-und-abnahme) | P4, P6 |
| Original und Zugriffsgrenze | Zulässiger Anhang hat richtigen Typ und SHA-256. Fremde Anhangs-ID, falsche Nachricht und zu große Antwort liefern keine Teilbytes. | P3–P5 |
| Original im ChatGPT-Modell | PDF und DOCX liefern im normalen Web- und Mobil-Chat Prüfwerte, die ausschließlich in den Dateien stehen. Bei Fehler sind Format, Host und tatsächlicher Transport dokumentiert. | P1, P6 |
| Veröffentlichung | CI arbeitet synthetisch. Tarballs, amd64-Image und öffentliche Beispiele enthalten nur projektbezogene Dateien. Standard-Compose-Datei veröffentlicht keinen Host-Port. | P5–P6 |
| Betrieb und Rückkehr | Containerwechsel erhält Zustand. Rollback und Widerruf zeigen ein überprüfbares Ergebnis. | I2–I3 |

## Beispiel für die Arbeitsübergabe

Die separat reviewbaren [Client-Aufträge A und B](05-api-client.md#arbeitsübergabe) liefern Transport, Sitzung und typisierte API-Operationen. Die folgende Übergabe betrifft P3 in der Integrationsphase nach Client B.

> Implementiere P3 aus `docs/implementierung/02-erste-version.md`. Verwende die von P2 bereitgestellte Sitzung, den dokumentierten KitaPlus-Vertrag und synthetische Fixtures. Liefere den Diff, Testergebnisse und die verbleibenden Live-Abgleiche. Falls ein Upstream-Feld unklar ist, dokumentiere den Befund und die betroffene Abnahme.

> Reviewe P3 unabhängig anhand von `docs/implementierung/02-erste-version.md`, `docs/kitaplus-api.md` und `docs/tool-schnittstelle.md`. Prüfe Paginierung, referenzgebundene Datei-Zuordnung und Bytegleichheit. Melde tatsächliche Fehler zuerst und liste getrennt noch nicht durchgeführte Live-Prüfungen.
