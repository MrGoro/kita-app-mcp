# Dokumentation

Geordnet in **aktuelle Dokumentation** (gilt für den aktuellen Stand) und **historische Recherche und Arbeitsstände** (Beleg- und Planungshistorie, nicht Gegenwartsbeschreibung). Im Zweifel gilt das aktuelle Dokument; die historischen Dokumente erklären Herkunft und Begründung.

Dies ist ein inoffizielles Projekt: KitaPlus veröffentlicht keine Entwicklerdokumentation für den Eltern-Zugang. Der Zugang stützt sich auf den öffentlichen PWA-Client und die MIT-lizenzierte Home-Assistant-Integration [`dbl-mm/ha-kitaplus`](https://github.com/dbl-mm/ha-kitaplus) als Referenz; beide Quellen sind in der [Recherche](recherche.md) und [API-Referenz](kitaplus-api.md) mit geprüftem Stand dokumentiert. Es wird kein Quellcode der Referenz übernommen; Repository, Tests und Beispiele enthalten ausschließlich synthetische Daten. Lizenz: [MIT](../LICENSE).

## Aktuelle Dokumentation

| Dokument | Inhalt |
|---|---|
| [Quickstart](../README.md) | Installation, Anmeldung, CLI-Lesen, Dienststart, Opt-in-Flags, Docker und GHCR |
| [Tool-Vertrag und Sicherheit](tool-schnittstelle.md) | Lesekatalog mit Defaults und Datumsfenstern, Mahlzeiten-Übersicht, Kind- und Kontoauswahl, prepare/approve/submit-Ablauf, Konflikte, unklarer Ausgang, Dateiübergabe, Fehlercodes |
| [MCP-Betrieb und Abnahme](mcp-betrieb.md) | Streamable HTTP und stdio, Client-Beispiele, HTTP-Schutz, ChatGPT-Varianten, Fixture- vs. Live-Abnahme |
| [Docker-Betrieb, Veröffentlichung und Recovery](docker-betrieb.md) | Image, Compose, GHCR-Publish, Release-Prüfpflicht, Sitzung, Wiederanmeldung, Volume- und Auftrags Recovery |
| [Lokale Freigabegrenze (F2)](freigabe-f2.md) | Auftragsbuch, Vertrauensmodell, TTY-Freigabe, Sperr- und Blockiersemantik |

## Historische Recherche und Arbeitsstände

Diese Dokumente halten prüfbare Befunde und Planungsstände fest. Sie sind nicht die aktuelle Beschreibung; widersprechende Angaben in ihnen sind absichtlich historisch.

| Dokument | Rolle |
|---|---|
| [Recherche](recherche.md) | Anbieterquellen, PWA-Prüfung, Home-Assistant-Referenz, Zugangsentscheidung (Stand 6.12.2026) |
| [KitaPlus-API](kitaplus-api.md) | Technische API-Referenz aus PWA-, HA- und Fixture-Befunden (Stand 6.12.2026) |
| [Architektur](architektur.md) | Bausteinentwurf für Client, Fachlogik, MCP und Betrieb |
| [MCP-Design](mcp-design.md) | Tool-Design-Entwurf, Elternfragen, Modell-Review-Grundlagen |
| [Folgefunktionen](folgefunktionen.md) | Design- und Abnahmehistorie für Abwesenheiten und Verpflegung; der umgesetzte Vertrag steht im [Tool-Vertrag](tool-schnittstelle.md) |
| [Roadmap](roadmap.md) | Ursprünglicher MVP-Umfang, Reihenfolge und Abnahmekriterien |
| [Designentscheidungen](entscheidungen.md) | Vereinbarte und festgelegte Entscheidungen mit Neubewertungsanlässen |
| [Implementierungspläne](implementierung/README.md) | Arbeitspakete, Review- und Prüfprotokolle, Auftragsbriefe (Arbeitsstände) |
