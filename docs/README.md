# KitaPlus als Tool und MCP-Server

Planungsstand vom 6. Dezember 2026.

Geplant sind ein quelloffener TypeScript-API-Client, ein darauf aufbauender MCP-Server und ein Docker-Image für `linux/amd64` zum Selbstbetrieb. Pro Installation wird zunächst ein Elternkonto unterstützt. Der erste brauchbare Stand umfasst Termine und Schließtage, Schwarzes Brett und persönliches Postfach. Ausgewählte PDF- und Word-Anhänge gelangen als unveränderte Originaldateien in den ChatGPT-Modellkontext, auch mobil. Codex eignet sich für den frühen lokalen Test.

## Dokumente

| Dokument | Inhalt |
|---|---|
| [Recherche](recherche.md) | Anbieterquellen, Home Assistant, Kalenderexport, alternative Zugänge und Aussagekraft der Quellen |
| [KitaPlus-API](kitaplus-api.md) | Backend, Anmeldung, Lese-Endpunkte, Datenformate und offene Prüfungen |
| [Architektur](architektur.md) | Bausteine für Datenzugriff, lokale CLI, MCP, Sitzungsverwaltung und Betrieb |
| [MCP-Design](mcp-design.md) | Recherche, Elternfragen, Zusammenspiel der Tools, Dateikontext und Modell-Review |
| [Tool-Schnittstelle](tool-schnittstelle.md) | Entwurf für CLI und MCP mit Eingaben, Ergebnissen und Fehlern |
| [MCP-Transporte und ChatGPT](mcp-betrieb.md) | Aktueller Standard, lokaler Einstieg, privater Tunnel und öffentliche HTTPS-Variante |
| [Docker und Veröffentlichung](docker-betrieb.md) | Generisches Image, Sitzungsdaten, Konfiguration, Netzwerk und Release-Abnahme |
| [MVP und Ausbaustufen](roadmap.md) | Alltagsfragen, Reihenfolge, Abnahme und offene Produktentscheidungen |
| [Abwesenheiten und Verpflegung](folgefunktionen.md) | Erkenntnisse aus der PWA und Plan für Kindwahl, Bestellstatus und spätere Schreibvorgänge |
| [Lokale Freigabegrenze](freigabe-f2.md) | F2: lokales Auftragsbuch und interaktive CLI-Freigabe mit engem Vertrauensmodell |
| [Designentscheidungen](entscheidungen.md) | Begründete Vorschläge, Alternativen und Auslöser für eine Neubewertung |
| [Implementierungspläne](implementierung/README.md) | Arbeitspakete, Infrastruktur, Prüfung der Originaldateien und unabhängiges Review |

Die öffentlichen App-Dateien und der Code der Home-Assistant-Integration sind geprüft. Offen sind Konto- und Modultests sowie die Ende-zu-Ende-Prüfung der nativen Dateiübergabe in ChatGPT. Die erste Version bleibt fachlich lesend. Abwesenheitsmeldungen sowie Essensdaten und Buchungen sind Folgefunktionen.
