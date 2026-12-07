# Entwurf für CLI und MCP-Tools

CLI und MCP nutzen dieselben Eingaberegeln und fachlichen Ergebnisfelder. Die folgenden Namen und Arbeitsgrenzen sind der Vorschlag für die erste Implementierung. Elternfragen, MCP-Fähigkeiten und Modell-Review stehen im [MCP-Design](mcp-design.md). Die tatsächlichen Grenzen der Browser-API und des ChatGPT-Hosts werden in den Testpaketen bestätigt.

Der [Arbeitsvertrag für den Mitteilungsdienst](implementierung/09-mitteilungsdienst.md) konkretisiert Suche, Cursor, Referenzen und Autorisierung für die erste Umsetzung.

| MCP-Tool | CLI-Entsprechung | Eingabe | Ergebnis |
|---|---|---|---|
| `kita_list_events` | `kitaplus-mcp events` | `from`, `to` als lokale Datumswerte und optional `type` mit `event`, `closure` oder `holiday` | Termine, Schließtage und Feiertage mit Titel, Beginn, Ende, Ganztagsstatus und Quelle. |
| `kita_find_messages` | `kitaplus-mcp messages` | Optional `query`, `has_attachments`, `source` mit `board`, `inbox` oder `all` sowie `from`, `to`, `limit` und `cursor` | Titel, Datum, Quellenreferenz, Zuordnung soweit verfügbar, strukturierte Rückmeldung/Frist und Anhangsliste. Bei Stichwortsuche zusätzlich geprüfte Felder und die Felder, in denen der Begriff vorkam. |
| `kita_get_message` | `kitaplus-mcp message` | `message_ref` aus einem Listentreffer, optional `cursor` für die Fortsetzung | Volltext in Klartext, Angaben aus der Liste und zugehörige Anhänge. Bei sehr langen Inhalten Teilgrenzen mit Fortsetzung. |
| `kita_get_attachment` | `kitaplus-mcp attachment download` | `message_ref`, `attachment_ref` | Unveränderte Datei als binärer Inhalt für den Host. Strukturierte Metadaten enthalten Dateiname, MIME-Typ, Größe und den Bezug zur Mitteilung. |

`kitaplus-mcp login` und `kitaplus-mcp status` sind lokale Verwaltungsbefehle. Ein lokaler Download schreibt an einen vom Nutzer gewählten Pfad. Die MCP-Tools nehmen Referenzen aus sichtbaren Nachrichten an.

## Ein- und Ausgaben

- Kalendertage als `YYYY-MM-DD` in `Europe/Berlin`. `from` und `to` schließen beide Tage ein. Werte werden intern auf ein halboffenes Intervall normalisiert. Ganztägige Daten bleiben Kalenderdaten, Uhrzeiten enthalten einen UTC-Offset. Überschneidende mehrtägige Termine werden berücksichtigt. Bei ungeklärtem Monatsüberhang bleibt die betroffene Abdeckung sichtbar. Arbeitsgrenze für einen Kalenderaufruf sind 93 Tage. Längere Zeiträume können in mehrere Aufrufe geteilt werden.
- Die Mitteilungssuche nutzt standardmäßig `source=all` und 20 Treffer pro Aufruf. Die Obergrenze für `limit` ist 50. Ohne Datumsangaben gelten die jüngsten 30 Kalendertage einschließlich heute in Kita-Zeitzone. Ein ausdrücklich gesetzter Zeitraum kann ältere Nachrichten im geprüften Ausschnitt umfassen. Ohne `query` liefert das Tool die neuesten erfassten Einträge. Mit `query` prüft es Titel und Dateinamen auf den normalisierten Suchbegriff. `has_attachments=true` grenzt auf sichtbare Mitteilungen mit Anhang ein. Ein Cursor setzt dieselbe Abfrage im selben Profil innerhalb des überprüften Datenausschnitts fort. Die Ergebnisse nennen die tatsächlich geprüfte Reichweite. Abrufbudgets und verifizierte Seitenenden bestimmen die Abdeckung.
- Meldung und Anhang erhalten eine projektspezifische Referenz, die an Quelle und Elternprofil gebunden ist. Die Referenz bleibt zwischen getrennten CLI-Aufrufen nutzbar und ist kein Berechtigungsnachweis. Der Detailpfad löst sie durch einen begrenzten Wiederabruf sichtbarer Einträge auf. Ein Lookup-Hinweis erlaubt das Wiederfinden im abgefragten Fenster. Für einen Anhang muss dabei die Zuordnung zur konkreten Nachricht erneut bestätigt werden. Bei einer veralteten Referenz muss die Liste erneut abgefragt werden.
- Listenresultate enthalten `items`, `as_of`, `coverage`, `next_cursor` und `warnings`. `coverage` zeigt angefragten Zeitraum, pro Quelle die tatsächliche Abdeckung und bei Stichwortsuche die geprüften Felder. Ein Cursor signalisiert, dass weitere Seiten geprüft werden können. Eine Teilauskunft benennt unvollständige, gestörte oder deaktivierte Quellen. Ein aktuell geprüfter Bereich ohne Treffer ist damit eindeutig. Ein fehlender Cursor allein sagt nichts über die Vollständigkeit.
- Ein Treffer enthält strukturierte Felder für Versand-/Veröffentlichungsdatum, Rückmeldestatus und Frist, soweit verfügbar, und Text erst im Detail. Abgelaufene und offene Rückmeldungen werden unterschieden. Eine im Dokument gefundene Frist kann der Assistent mit Quellenbezug wiedergeben. Sie wird nicht als Status aus der KitaPlus-API ausgegeben.
- Wenn Titel und Nachricht wenig aussagen, kann der Assistent passende jüngere Anhänge über Datum, Quelle und Dateinamen eingrenzen und einzelne Dokumente gezielt anfordern. Ein Treffer oder fehlender Treffer gilt für den abgefragten Ausschnitt.
- Das Original steckt im binären Ausgabekanal. `structuredContent` enthält Referenz und Metadaten. Der Startwert für die direkte Übergabe sind 6 MiB je Original, damit Base64 und Antwortfelder Platz unter der dokumentierten Tunnelgrenze von 10 MiB haben. P1 bestimmt die tatsächliche Host-Grenze und prüft die komplette Antwortgröße. Bei einer Überschreitung kommt ein ausdrücklicher Fehler. Die Datei wird nur vollständig weitergegeben. Der Anhangspfad kennt keinen eigenen Seiten-Cursor.
- Tool-Beschreibungen formulieren, wann das Modell eine Suche, ein einzelnes Detail oder einen Anhang aufrufen soll. Eingaben und fachliche Ausgaben werden validiert. `structuredContent` folgt dem veröffentlichten `outputSchema`. Die kompakte JSON-Darstellung im Textblock dient der Kompatibilität, die Originalbytes stehen nur im binären Block. Die geplanten Lesetools deklarieren nach bestätigter Wirkung `readOnlyHint: true`, `openWorldHint: false` und `destructiveHint: false`. Berechtigungen und erlaubte Endpunkte prüft der Server für jeden Aufruf. [MCP-Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [OpenAI-Tool-Leitfaden](https://developers.openai.com/plugins/plan/tools)

## Kalender: belegbare Annahmen bis zur Klärung mit der PWA

Der Kalenderdienst (`CalendarService` in `packages/mcp`) trifft bis zur Prüfung an der PWA Annahmen, die er im Ergebnis sichtbar macht (`coverage.assumptions` und `items[].assumptions`):

- **Monatsüberhang (unbewiesen):** Abgerufen werden die Monatsseiten des Fensters plus je eine Grenzseite davor und danach. Ob KitaPlus einen Termin auf jeder Monatsseite listet, die er überschneidet, ist ungeprüft; ein weiter zurück beginnender, aber noch überschneidender Termin kann fehlen. Quelle: HA liest nur den aktuellen und den folgenden Monat ([HA-Abruflogik](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/coordinator.py#L265-L295), nachgestellt in [kitaplus-api.md](kitaplus-api.md)).
- **Ganztags-Grenze (unbewiesen):** Zeitdaten ohne Uhrzeitteil gelten als Kalenderdaten; Mitternacht bis Mitternacht sowie ein Ende bei 23:59 gelten als ganztägig; ein Mitternachts-Ende ist exklusiv (`2026-06-09T00:00` bis `2026-06-13T00:00` deckt die ganzen Tage 9.–12. Juni ab). Die echte Bedeutung von `startdatum`/`enddatum` ist ungeklärt; betroffene Einträge tragen `all-day-boundary-assumed` oder `date-only-treated-as-all-day`. Quelle: HA interpretiert Mitternacht bis Mitternacht oder 23:59 als ganztägig ([Kalenderabbildung in HA](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/calendar.py), nachgestellt in [kitaplus-api.md](kitaplus-api.md)).
- **Sommerzeit-Umstellung:** Eine lokale Uhrzeit, die es an der Umstellung nicht gibt (`dst-gap-shifted-forward`), wird vorverschoben; eine zweimalige lokale Uhrzeit (`dst-ambiguous-first-occurrence`) nutzt den ersten Durchlauf. Beides ist am Eintrag vermerkt.
- `coverage.status` beschreibt die abgefragten Monatsseiten und auswertbaren Einträge. Fehlschläge auf Folgeseiten, widersprüchliche Seitenzahlen und ausgelassene Einträge mit unlesbarem Start melden Teilabdeckung. `coverage.overlapCoverage` bleibt `unverified`, bis die PWA den Monatsüberhang belegt.
- Schließtag und Feiertag bleiben getrennte Merkmale. Ein Eintrag kann beide tragen. Ein leeres Ergebnis sagt allein nichts über Öffnungszeiten oder Betreuung aus.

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

Fachliche Ausführungsfehler erhalten mit `isError: true` einen stabilen Code und einen nächsten Schritt für Assistent oder Nutzer. Protokollfehler verwendet der Adapter für ungültige RPC-Anfragen und unbekannte Tools. Ein zulässiges Ergebnis mit einzelnen fehlenden Quellen oder Seiten kennzeichnet seine Reichweite in `coverage` und `warnings`.
