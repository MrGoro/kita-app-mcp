# Architekturentwurf

> **Historischer Entwurf (Planungsstand).** Dieser Entwurf beschreibt die Ausgangslage der Planung, nicht den umgesetzten Stand. Der umgesetzte Vertrag steht im [Tool-Vertrag](tool-schnittstelle.md), Entscheidungen und Umsetzungshistorie in [Designentscheidungen](entscheidungen.md) und [Implementierungsplänen](implementierung/README.md).

Geplant ist ein gemeinsames TypeScript-Repository mit zwei Paketen. Für Entwicklung und Container ist die jeweils aktuell überprüfte Node.js-LTS-Version vorgesehen. KitaPlus-Aufrufe können mit Node-`fetch` und typgeprüften DTOs auskommen. Der Python-Client der Home-Assistant-Integration bleibt Referenz für das Verhalten von KitaPlus. [Abhängigkeiten und Basis-Image](implementierung/README.md#abhängigkeiten-und-basis-image) · [Node.js-Versionen](https://nodejs.org/en/about/previous-releases) · [HA-API-Client](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/client.py)

```mermaid
flowchart LR
    CLI["Lokale CLI"] --> Core["Fachlogik"]
    Codex["Codex lokal"] --> MCP["MCP-Adapter"]
    ChatGPT["ChatGPT Web und mobil"] --> Access["Secure MCP Tunnel oder HTTPS"]
    Access --> MCP
    MCP --> Core
    Core --> Client["KitaPlus-API-Client"]
    Client --> Session["Geschützter Sitzungsspeicher"]
    Client --> Provider["KitaPlus-Backend"]
```

## Verantwortlichkeiten

| Baustein | Verantwortung |
|---|---|
| API-Client (`packages/client`) | Eigenständig nutzbare Bibliothek für HTTP, typisierte Daten, Sitzung und Erneuerung, Paginierung sowie bytegetreuen Download. Die Ausgabe für einen bestimmten MCP-Host wird im MCP-Paket umgesetzt. |
| Fachlogik im MCP-Paket | Bündelt Upstream-Aufrufe, bereitet Kalender und Rückmeldungen auf, durchsucht Brett und Postfach im geprüften Ausschnitt und überprüft die Zuordnung sichtbarer Anhänge. CLI und MCP teilen diese Logik. |
| Dateiübergabe im MCP-Paket | Übergibt Originalbytes, Dateiname und MIME-Typ über den bestätigten Pfad an den aufrufenden Host. Ein fehlgeschlagener Dateiaufruf lässt die Mitteilung weiterhin abrufbar. |
| CLI im MCP-Paket | Start, lokale Anmeldung, Sitzungsstatus und Abruf zum Abgleich mit der PWA. Ein expliziter Download kann ein Original lokal speichern. |
| MCP (`packages/mcp`) | Registriert Tools für Elternfragen, verwaltet Transport und Zugriff und liefert strukturierte, belegbare Ergebnisse für die Folgeaufrufe und Antworten des Modells. Lokale und entfernte Clients erhalten denselben fachlichen Vertrag. [MCP-Design](mcp-design.md) |
| Betrieb | Lokaler Node-Start oder dauerhaft laufender Docker-Dienst. Konfiguration, Schlüssel und Sitzungsdateien kommen zur Laufzeit hinzu. [Docker-Betrieb](docker-betrieb.md) |

## Sitzungsverwaltung

- Pro Installation gibt es zunächst ein Elternkonto und genau einen logischen Verwalter seiner KitaPlus-Sitzung. Konto, Kind, Einrichtung, KitaPlus-Elternkonto der Einrichtung und Verpflegungskonto sind getrennte Identitäten. Die Bibliothek behandelt `kinder[]` als Liste. Der erste reale Test nutzt ein Kind, ein synthetischer Test zwei Kinder und getrennte Zuordnungen. Beim Zugriff mehrerer Prozesse auf denselben Sitzungsstand gehören Refresh, erneutes Lesen unter Sperre und das Speichern eines rotierten Tokens zusammen. Der Docker-Start verwendet eine Dienstinstanz pro Sitzungsspeicher.
- Anmeldung per lokaler CLI oder administrativem Einrichtungsbefehl. Passwort und Einmalcode bleiben kurz im Prozess. Laufzeit-Secrets und Refresh-Token gehen in einen vom Projektverzeichnis getrennten Speicher mit begrenzten Zugriffsrechten. Im Container wird der Sitzungsspeicher gemountet, statische Secrets kommen als eigene Dateimounts hinzu.
- Auf einen ungültigen Zugriffstoken folgt höchstens ein koordinierter Refresh mit Wiederholung des ursprünglichen Leseaufrufs. Eindeutige Sperre, abgewiesener Refresh oder abgelaufene Sitzung führen zu einem sichtbaren Reauth-Status. Eine spätere Anfrage löst keine neue Passwortanmeldung aus. Ist nach einem Transportfehler unklar, ob der Server den Refresh-Token schon rotiert hat, bekommt die Sitzung einen eindeutigen Fehlerzustand. Leseabfragen erhalten Zeitlimits sowie begrenzte Wiederholungen bei transienten Fehlern oder `429` unter Beachtung von `Retry-After`.
- KitaPlus-Zugang, Tunnel-Runtime-Key und die Identität des ChatGPT-Nutzers haben getrennte Aufgaben. Der Zielbetrieb ordnet die zugelassene MCP-Identität einem freigeschalteten Profil zu. Der Konto- oder Kita-Kontext wird aus dieser Zuordnung übernommen. Ein Feld im Tool-Aufruf kann ihn nicht frei wählen.

## Anhänge als Kernfunktion

1. Die Liste enthält Titel, Nachrichtenreferenz und die verfügbaren Anhänge mit Anzeigename und Typ. Das Nachrichten-Detail gibt den Text und die ausgewählten Anhänge zur weiteren Abfrage aus.
2. Der Übergang vom Elternkonto zum Dokument erfolgt über die bereits autorisierte Nachricht und eine darin enthaltene Anhangsreferenz. Der Adapter bestimmt den passenden Download-Endpunkt. Ein MCP-Aufruf enthält keine beliebige URL, rohe Dateipfad-Angabe oder beliebige Konto-ID.
3. Der Client dekodiert das KitaPlus-Base64 und liefert unveränderte Bytes, einen sicheren Anzeigenamen und den geprüften MIME-Typ. Grenzen für Antwortgröße und Laufzeit gelten auch vor der Dekodierung. Der Dienst verarbeitet die Datei auf Anforderung und hält sie so kurz wie möglich im Speicher.
4. Der MCP-Adapter übergibt das Original als Binärinhalt. Das bevorzugte Format ist eine eingebettete MCP-Ressource im Tool-Ergebnis. Falls der ChatGPT-Host diesen Pfad nicht bis zum Modell durchreicht, wird als nächster Transport eine eingebettete Ressource über die MCP-App-Brücke geprüft. Beide Pfade verwenden dieselben Originalbytes. [Dateipfade und Abnahme](mcp-betrieb.md#vollständige-anhänge-in-chatgpt)
5. Dateiname und Inhalt bleiben Quellenmaterial. Metadaten, Vorschau oder ein Download für den Nutzer sind eigene Ausgaben. Welche Dateitypen oder Größen eine zusätzliche Verarbeitung erfordern, wird erst bei einer reproduzierbaren Lücke entschieden. Der Grundentwurf enthält keine PDF- oder Word-Parser.

## Datenhaltung und Fehler

- Normale Abfragen lesen bei Bedarf. Der MVP benötigt voraussichtlich weder Vollindex noch dauerhaftes Nachrichten- oder Dokumentarchiv. Kurze Wiederverwendung einer Antwort ist möglich, wenn Abrufzeit, Reichweite und Kontokontext sichtbar bleiben. Das Ergebnis nennt die tatsächlich abgefragten Zeiträume und Quellen.
- Browser und Python-Client bleiben Datenquellen für Abgleich und manuelle Kontrolle. Terminlogik nutzt die Kita-Zeitzone, für diesen Entwurf `Europe/Berlin`. Ganztägige Einträge, mehrere Tage und unklare Endzeitpunkte werden mit eigenen Feldern modelliert. Paginierung und bedingte Verfügbarkeit werden im [Tool-Vertrag](tool-schnittstelle.md) abgebildet.
- Protokolle enthalten Operation, Statusklasse, Dauer und Ergebnisanzahl. Zugangsdaten, Anhangsnamen, Kinderprofile, Volltexte und Rohantworten gehören nicht in Logs oder öffentliche Testdaten. Die Übertragung an ChatGPT ist auf das angeforderte Original beschränkt.

## Veröffentlichung und Selbstbetrieb

Ein Repository mit gemeinsamem Versionsstand genügt für den Anfang. Die Bibliothek kann separat eingebunden werden. Das MCP-Paket liefert das ausführbare Kommando. Das Docker-Image enthält die gleichen Pakete und läuft mit einer generischen Compose-Konfiguration. Der Release-Plan umfasst zwei npm-Pakete unter MIT und ein OCI-Image. Öffentliche Testdaten sind vollständig synthetisch. Beispielkonfigurationen verwenden Platzhalter. Private Deployments und Live-Testdaten bleiben außerhalb des Repositorys. Bei Übernahme von Code der HA-Integration bleiben deren MIT-Lizenztext und Urheberhinweis erhalten. [Release-Plan](docker-betrieb.md) · [Upstream-Lizenz](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/LICENSE)
