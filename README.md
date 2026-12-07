# KitaPlus MCP

Ein unabhängiges TypeScript-Projekt für den lesenden Zugriff auf Termine, Mitteilungen und Originalanhänge aus der KitaPlus-Eltern-App. Das Repository enthält zwei npm-Workspaces, einen API-Client und einen MCP-Server. Aktuell lässt sich der MCP-Transport mit synthetischen PDF- und Word-Dateien prüfen.

## Einrichten und prüfen

Die Node-Version steht in [`.node-version`](.node-version). Die npm-Version steht unter `packageManager` in [`package.json`](package.json).

```sh
npm install --global "$(node -p "require('./package.json').packageManager")"
npm ci
npm run typecheck
npm test
```

`npm test` kompiliert beide Workspaces und prüft den MCP-Transport über stdio und Streamable HTTP. `npm run verify:originals` prüft beide synthetischen Originale mit dem offiziellen MCP-Client, Hash, Größe und Antwortkanal; `npm run verify:originals:large` ergänzt ein größeres PDF bis unter das Tunnel-Limit. Der API-Client exportiert bereits den Backend-Ursprung. Anmeldung und Datenabruf folgen im [Umsetzungsplan](docs/implementierung/02-erste-version.md). Der private ChatGPT-Test ist im [P1/I1-Prüfprotokoll](docs/implementierung/07-p1-i1-pruefprotokoll.md) vorbereitet.

## Synthetischen MCP-Dienst starten

```sh
node packages/mcp/dist/cli.js fixture serve
```

Der Dienst ist lokal unter `http://127.0.0.1:3000/mcp` erreichbar. Das Tool `kita_test_get_original` akzeptiert `{"format":"pdf"}` oder `{"format":"docx"}`. Für stdio startet ein MCP-Client denselben Einstieg mit den Argumenten `fixture stdio`.

Der [Compose-Stack](compose.yaml) stellt den MCP-Endpunkt im Compose-Netz unter `http://kitaplus-mcp:3000/mcp` bereit. Der Dienst liest seinen Bearer-Token aus einer Datei.

```sh
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token
```

Der Containerprozess kann so die eingebundene Datei lesen. Das Host-Verzeichnis schützt den Zugriff auf die Datei. Die Standardkonfiguration veröffentlicht keinen Host-Port. `docker compose down` stoppt den Testdienst.

### Image aus GHCR starten

GitHub Actions baut und testet das Image für `linux/amd64`. Ein erfolgreicher Lauf auf `main` veröffentlicht das geprüfte Image unter `main` und `sha-<vollständiger Commit-SHA>`. Für ein festes Deployment steht der Registry-Digest in der Zusammenfassung des Publish-Jobs. Verwende den untenstehenden Befehl mit der dort angezeigten Image-Referenz. Bei einem privaten Paket melde Docker zuvor mit einem GitHub-Zugang mit `read:packages` an. [GHCR-Anmeldung](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

```sh
KITAPLUS_IMAGE='ghcr.io/owner/repository@sha256:<digest>' docker compose up --no-build --pull always --wait
```

Für einen lokalen Entwicklungsbuild steht `docker compose up --build --wait` zur Verfügung. `bash scripts/smoke-container.sh` führt einen eigenständigen Testlauf mit temporärem Token und Loopback-Port durch und räumt Container und Netzwerk anschließend auf.

## Projektstand und Planung

- [Architektur und API-Recherche](docs/README.md)
- [Dateitest und ChatGPT-Abnahme](docs/implementierung/01-machbarkeit.md)
- [Umsetzung, Infrastruktur und Review](docs/implementierung/README.md)

Dieses Projekt ist unabhängig vom Anbieter der KitaPlus-Eltern-App. [MIT-Lizenz](LICENSE)
