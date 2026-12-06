# Entwurf für CLI und MCP-Tools

CLI und MCP nutzen dieselben Eingaberegeln und Ergebnisfelder. Die folgenden Namen und Arbeitsgrenzen bilden den Vertrag für die erste Implementierung. Tatsächliche Grenzen der Browser-API und des ChatGPT-Hosts werden in den Testpaketen bestätigt.

| MCP-Tool | CLI-Entsprechung | Eingabe | Ergebnis |
|---|---|---|---|
| `kita_list_events` | `kitaplus events` | `from`, `to` als lokale Datumswerte und optional `type` mit `event`, `closure` oder `holiday` | Termine, Schließtage und Feiertage mit Titel, Beginn, Ende, Ganztagsstatus und Quelle. |
| `kita_list_messages` | `kitaplus messages` | Optional `source` mit `board`, `inbox` oder `all` sowie `from`, `to`, `limit` und `cursor` | Titel, Datum, Quellenreferenz, Zuordnung soweit verfügbar, strukturierte Rückmeldung/Frist und Anhangsliste. |
| `kita_get_message` | `kitaplus message` | `message_ref` aus einem Listentreffer, optional `cursor` für die Fortsetzung | Volltext in Klartext, Angaben aus der Liste und zugehörige Anhänge. Bei sehr langen Inhalten Teilgrenzen mit Fortsetzung. |
| `kita_get_attachment` | `kitaplus attachment download` | `message_ref`, `attachment_ref` | Unveränderte Datei als binärer Inhalt für den Host. Strukturierte Metadaten enthalten Dateiname, MIME-Typ, Größe und den Bezug zur Mitteilung. |

`kitaplus login` und `kitaplus status` sind lokale Verwaltungsbefehle. Ein lokaler Download schreibt an einen vom Nutzer gewählten Pfad. Die MCP-Tools nehmen Referenzen aus sichtbaren Nachrichten an.

## Ein- und Ausgaben

- Kalendertage als `YYYY-MM-DD` in `Europe/Berlin`. `from` und `to` schließen beide Tage ein. Werte werden intern auf ein halboffenes Intervall normalisiert. Ganztägige Daten bleiben Kalenderdaten, Uhrzeiten enthalten einen UTC-Offset. Überschneidende mehrtägige Termine werden berücksichtigt. Bei ungeklärtem Monatsüberhang bleibt die betroffene Abdeckung sichtbar. Arbeitsgrenze für einen Kalenderaufruf sind 93 Tage. Längere Zeiträume können in mehrere Aufrufe geteilt werden.
- Die Mitteilungsliste nutzt standardmäßig `source=all` und 20 Einträge pro Aufruf. Der erste Entwurf begrenzt `limit` auf 50. Ein Cursor setzt dieselbe Abfrage fort und trägt die Position pro Quelle. Bei bestätigter Quellreihenfolge bleibt die Reihenfolge auch beim Zusammenführen stabil. Kann ein Filter oder Trefferfenster im Upstream nur teilweise geprüft werden, wird diese Grenze angegeben.
- Meldung und Anhang erhalten eine projektspezifische Referenz, die an Quelle und Elternprofil gebunden ist. Die Referenz bleibt zwischen getrennten CLI-Aufrufen nutzbar und ist kein Berechtigungsnachweis. Der Detailpfad löst sie durch einen begrenzten Wiederabruf sichtbarer Einträge auf. Ein Lookup-Hinweis erlaubt das Wiederfinden im abgefragten Fenster. Für einen Anhang muss dabei die Zuordnung zur konkreten Nachricht erneut bestätigt werden. Bei einer veralteten Referenz muss die Liste erneut abgefragt werden.
- Listenresultate enthalten `items`, `as_of`, `coverage`, `next_cursor` und `warnings`. `coverage` zeigt Zeitraum und pro Quelle die tatsächliche Abdeckung. Bei einer Teilauskunft ist erkennbar, welche Quelle fehlte. Ein aktueller Abruf ohne Treffer ist erkennbar anders als ein defekter oder deaktivierter Abruf.
- Ein Treffer enthält strukturierte Felder für Versand-/Veröffentlichungsdatum, Rückmeldestatus und Frist, soweit verfügbar, und Text erst im Detail. Abgelaufene und offene Rückmeldungen werden unterschieden. Eine im Dokument gefundene Frist kann der Assistent mit Quellenbezug wiedergeben. Sie wird nicht als Status aus der KitaPlus-API ausgegeben.
- Wenn Titel und Nachricht wenig aussagen, kann der Assistent passende jüngere Anhänge über Datum, Quelle und Dateinamen eingrenzen und einzelne Dokumente gezielt anfordern. Ein Treffer oder fehlender Treffer gilt für den abgefragten Ausschnitt.
- Das Original steckt im binären Ausgabekanal. `structuredContent` enthält Referenz und Metadaten. Der Startwert für die direkte Übergabe sind 6 MiB je Original, damit Base64 und Antwortfelder Platz unter der dokumentierten Tunnelgrenze von 10 MiB haben. P1 bestimmt die tatsächliche Host-Grenze und prüft die komplette Antwortgröße. Bei einer Überschreitung kommt ein ausdrücklicher Fehler. Die Datei wird nur vollständig weitergegeben. Der Anhangspfad kennt keinen eigenen Seiten-Cursor.
- Tool-Beschreibungen formulieren, wann das Modell eine Liste, ein einzelnes Detail oder einen Anhang aufrufen soll. Typschemas validieren Eingaben und Ausgaben. Für ChatGPT wird die vorgesehene Leseoperation in den Tool-Metadaten dokumentiert, etwa mit `readOnlyHint`. Berechtigungen und die Endpunkt-Allowlist werden im Server geprüft. [MCP-Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [OpenAI-Anleitung zum MCP-Server](https://developers.openai.com/plugins/build/mcp-server)

## Fehler und Teilantworten

| Code | Verhalten |
|---|---|
| `invalid_input` | Verständliche Rückmeldung bei falschen Datumsgrenzen, ungültigem Filter oder Cursor. |
| `not_found` | Angefragte Quelle oder Referenz ist im aktuellen Elternprofil nicht zugänglich. |
| `reauth_required` | Elternkonto braucht eine neue lokale Anmeldung. Der Fehler enthält weder Passwort noch KitaPlus-Token. |
| `upstream_unavailable` / `rate_limited` | Wartung, Verbindungsfehler oder zu viele Abrufe. Ggf. mit Wartehinweis. |
| `module_unavailable` | Die Datenquelle ist nach einem belegten Befund für dieses Profil nicht verfügbar. |
| `upstream_schema_changed` | Die Quelle liefert ein unerwartetes Format. Vorhandene Ergebnisse anderer Quellen können als Teilantwort erhalten bleiben. |
| `attachment_unavailable` / `attachment_limit_exceeded` | Datei fehlt, ist beschädigt oder überschreitet die dokumentierte Grenze für die Übergabe. Die Referenz zur Mitteilung bleibt erhalten. |

Tool-Fehler werden über das vom SDK vorgesehene Fehlerformat ausgegeben. Ein zulässiges Ergebnis mit einzelnen fehlenden Quellen oder Seiten kennzeichnet seine Reichweite in `coverage` und `warnings`.
