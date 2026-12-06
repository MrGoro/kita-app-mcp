# Implementierungspläne

Hier liegen die Arbeitspläne für die [erste Version und ihre Ausbaustufen](../roadmap.md).

- [01 – Machbarkeit für Originaldateien und Eltern-Zugang](01-machbarkeit.md)
- [02 – Erste Version von Client, MCP und Docker-Image](02-erste-version.md)
- [03 – Repository, Testtunnel und private Inbetriebnahme](03-infrastruktur.md)
- [04 – Arbeitsübergabe und Review](04-review.md)

## Abhängigkeiten und Basis-Image

- Vor jeder Aufnahme oder Aktualisierung einer direkten Abhängigkeit den aktuellen stabilen Release im offiziellen Register abfragen. Für npm beispielsweise `npm view <paket> dist-tags --json` und `npm view <paket>@latest engines peerDependencies --json`. Bei einem SDK mit mehreren Paketnamen zusätzlich das aktuelle Upstream-README und die Releases prüfen. Auch vor dem ersten Build Node.js-LTS und den passenden Linux-amd64-Tag in den offiziellen Quellen erneut prüfen.
- Die neueste stabile Version ist der Ausgangspunkt. Die ausgewählte Auflösung im Lockfile festhalten und das Container-Basis-Image für reproduzierbare Builds mit konkretem Tag und geprüftem Digest referenzieren.
- Wenn ein reproduzierbarer Kompatibilitätsfehler eine ältere Version erfordert, die geprüfte aktuelle Version, die gewählte ältere Version und den konkreten Grund dokumentieren und bei der Übergabe ausdrücklich nennen.

Versionsstand vom 6. Dezember 2026. Diese Werte wurden nachgeschlagen und dienen als Ausgangspunkt für die erneute Prüfung zur Umsetzung.

| Baustein | Geprüfter Stand | Einordnung |
|---|---|---|
| TypeScript | `7.0.2` | `latest` auf npm. |
| `@modelcontextprotocol/server` | `2.4.0` | `latest` auf npm. Serverpaket der aktuellen stabilen SDK-Linie. |
| `@modelcontextprotocol/node` | `2.1.2` | `latest` auf npm. Optionaler Node-HTTP-Adapter derselben SDK-Linie. |
| `@modelcontextprotocol/sdk` | `1.32.2` | `latest` unter dem Paketnamen der gepflegten v1-Linie. |
| Node.js und Docker-Basis | Node.js `26.14.0` LTS, `node:26.14.0-trixie-slim` | Offizieller Tag mit bestätigtem `linux/amd64`-Manifest. |

[npm view](https://docs.npmjs.com/cli/v11/commands/npm-view/) · [TypeScript bei npm](https://www.npmjs.com/package/typescript) · [MCP TypeScript SDK Releases](https://github.com/modelcontextprotocol/typescript-sdk/releases) · [Node.js 26.14.0 LTS](https://nodejs.org/en/blog/release/v26.14.0) · [Offizielles Node.js-Image](https://hub.docker.com/_/node)
