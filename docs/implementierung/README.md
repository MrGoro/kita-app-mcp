# Implementierungspläne

> **Historische Arbeitspläne (Auftrags- und Prüfprotokolldokumentation).** Diese Unterlagen dokumentieren die Arbeitspakete und Prüfungsläufe; sie sind keine aktuelle Betriebs- oder Vertragsbeschreibung.

Hier liegen die Arbeitspläne für die [erste Version und ihre Ausbaustufen](../roadmap.md).

- [01 – Machbarkeit für Originaldateien und Eltern-Zugang](01-machbarkeit.md)
- [02 – Erste Version von Client, MCP und Docker-Image](02-erste-version.md)
- [03 – Repository, Testtunnel und private Inbetriebnahme](03-infrastruktur.md)
- [04 – Arbeitsübergabe und Review](04-review.md)
- [05 – Eigenständiger API-Client für einen parallelen Arbeitsauftrag](05-api-client.md)
- [Kopierfertiger Auftrag für den API-Client](auftrag-api-client.txt)
- [06 – Review des API-Clients und nächste Arbeitspakete](06-client-review-und-weiterarbeit.md)
- [07 – P1/I1-Prüfprotokoll für Originaldateien und privaten Testtunnel](07-p1-i1-pruefprotokoll.md)
- [08 – Integrationsreview und Abnahmestand](08-integrationsreview.md)
- [09 – Mitteilungssuche, Referenzen und Originalabruf](09-mitteilungsdienst.md)
- [Auftrag für Qwen – Mitteilungssuche, Teil A](auftrag-mitteilungsdienst-a.txt)
- [Auftrag für Qwen – Referenzen, Details und Originalabruf, Teil B](auftrag-mitteilungsdienst-b.txt)
- [10 – Geplante Chat-Bestätigung und Essensstorno](10-chat-bestaetigung.md)
- [Auftrag für Qwen – Chat-Bestätigung und Essensstorno](auftrag-chat-bestaetigung.txt)
- [Gebündelter Bauauftrag für den MCP-Umbau](auftrag-mcp-umbau.txt)

## Abhängigkeiten und Basis-Image

- Vor jeder Aufnahme oder Aktualisierung einer direkten Abhängigkeit den aktuellen stabilen Release im offiziellen Register abfragen. Für npm beispielsweise `npm view <paket> dist-tags --json` und `npm view <paket>@latest engines peerDependencies --json`. Bei einem SDK mit mehreren Paketnamen zusätzlich das aktuelle Upstream-README und die Releases prüfen. Auch vor dem ersten Build Node.js-LTS und den passenden Linux-amd64-Tag in den offiziellen Quellen erneut prüfen.
- Die neueste stabile Version ist der Ausgangspunkt. Die ausgewählte Auflösung im Lockfile festhalten und das Container-Basis-Image für reproduzierbare Builds mit konkretem Tag und geprüftem Digest referenzieren.
- Wenn ein reproduzierbarer Kompatibilitätsfehler eine ältere Version erfordert, die geprüfte aktuelle Version, die gewählte ältere Version und den konkreten Grund dokumentieren und bei der Übergabe ausdrücklich nennen.

Versionsstand vom 6. Dezember 2026. Die verwendeten Versionen sind in den Paketmanifesten, dem Lockfile und dem Dockerfile festgehalten.

| Baustein | Geprüfter Stand | Einordnung |
|---|---|---|
| TypeScript | `7.0.2` | `latest` auf npm. |
| `@modelcontextprotocol/server` | `2.4.0` | `latest` auf npm. Serverpaket der aktuellen stabilen SDK-Linie. |
| `@modelcontextprotocol/node` | `2.1.2` | `latest` auf npm. Streamable-HTTP-Adapter. |
| `@modelcontextprotocol/client` | `2.4.0` | `latest` auf npm. MCP-Testclient. |
| `@types/node` | `26.6.11` | `latest` auf npm. Node-Typdefinitionen. |
| Zod | `4.6.7` | `latest` auf npm. Schemas für MCP-Tools. |
| npm | `12.2.3` | `latest` auf npm. Paketmanager für Build und Tests. |
| Node.js und Docker-Basis | Node.js `26.14.0` LTS, `node:26.14.0-trixie-slim` | Offizieller Tag mit Digest des `linux/amd64`-Manifests. |

[npm view](https://docs.npmjs.com/cli/v11/commands/npm-view/) · [TypeScript bei npm](https://www.npmjs.com/package/typescript) · [MCP TypeScript SDK Releases](https://github.com/modelcontextprotocol/typescript-sdk/releases) · [Node.js 26.14.0 LTS](https://nodejs.org/en/blog/release/v26.14.0) · [Offizielles Node.js-Image](https://hub.docker.com/_/node)
