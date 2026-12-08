# KitaPlus MCP

KitaPlus MCP ist ein unabhängiges TypeScript-Projekt für den Zugriff auf Termine, Mitteilungen, Originalanhänge, gebuchte Essenstage und den Kontostand der Verpflegung. Der API-Client und der MCP-Server liegen in zwei npm-Workspaces. Der Server stellt sechs Lesewerkzeuge über Streamable HTTP und stdio bereit. Mit synthetischen PDF- und Word-Dateien lässt sich die Übertragung von Originalen prüfen.

## Einrichten und prüfen

Die Node-Version steht in [`.node-version`](.node-version). Die npm-Version steht unter `packageManager` in [`package.json`](package.json).

```sh
npm install --global "$(node -p "require('./package.json').packageManager")"
npm ci
npm run typecheck
npm test
```

Der [API-Client](packages/client/README.md) unterstützt Anmeldung, Sitzungsverwaltung, Lesedaten und Originaldownloads. Der fachliche Kalenderdienst wertet Datumsfenster und die Abdeckung der Monatsseiten aus. Den Stand der produktiven Tools zeigt der [Umsetzungsplan](docs/implementierung/02-erste-version.md).

`npm test` kompiliert beide Workspaces und prüft Client, Kalenderdienst und MCP-Transport. Der Terminaltest verwendet `python3`. `npm run verify:originals` prüft beide synthetischen Originale mit dem offiziellen MCP-Client. `npm run verify:originals:large` verwendet zusätzlich `pdfunite` aus Poppler für ein größeres PDF. Den Web- und Mobiltest in ChatGPT beschreibt das [P1/I1-Prüfprotokoll](docs/implementierung/07-p1-i1-pruefprotokoll.md).

## Anmelden und lokal lesen

Alle Befehle laufen über das CLI `packages/mcp/dist/cli.js` (nach `npm ci` und Build verfügbar; im Workspace-Link auch als `kitaplus-mcp`). Der private Zustandsordner liegt plattformüblich unter `~/Library/Application Support/kitaplus-mcp` (macOS) bzw. `$XDG_STATE_HOME/kitaplus-mcp` (Linux) und enthält Sitzung, Installationsschlüssel und Diensttoken. `--state-dir DIR` oder `KITAPLUS_STATE_DIR` legt ihn frei.

```sh
node packages/mcp/dist/cli.js login     # E-Mail, Passwort und Einmalcode werden interaktiv und verdeckt abgefragt
node packages/mcp/dist/cli.js status    # Sitzungsstatus ohne Zugangsdaten
```

Passwort und Einmalcode werden nur interaktiv abgefragt, niemals als Argument, Umgebungsvariable oder Ausgabe übergeben. Ohne Terminal bricht `login` ab. Eine abgelaufene oder abgewiesene Sitzung meldet `status`; die erneute Anmeldung erfolgt mit demselben Befehl `login`.

Kalender, Mitteilungen und Anhänge kannst du auch über die CLI abrufen.

```sh
node packages/mcp/dist/cli.js events --from 2026-12-01 --to 2026-12-31
node packages/mcp/dist/cli.js messages --query "Elternabend" --source board --limit 10
node packages/mcp/dist/cli.js message --ref <message_ref aus messages>
node packages/mcp/dist/cli.js attachment download --message-ref <ref> --attachment-ref <ref> --out ~/Downloads/bericht.pdf
```

## Produktiven MCP-Dienst starten

```sh
node packages/mcp/dist/cli.js serve http     # Streamable HTTP auf 127.0.0.1:3000
node packages/mcp/dist/cli.js serve stdio    # derselbe Katalog über stdio
```

Jeder `POST /mcp` braucht den Bearer-Token aus `KITAPLUS_MCP_TOKEN_FILE` oder, ohne diese Variable, aus der Datei `mcp-token` im Zustandsordner (wird beim ersten Start erzeugt, Rechte 0600). Der Dienst bindet standardmäßig nur an Loopback; `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT` und `KITAPLUS_MCP_HOSTS` (kommagetrennte erlaubte `Host`-Werte) steuern das. `/healthz` und `/readyz` antworten ohne Token und ohne Kontodaten.

`KITAPLUS_ABSENCE_TOOLS=1` (auch `true` oder `on`) schaltet bei `serve http` und `serve stdio` zusätzlich die opt-in-Tools `kita_prepare_absence` und `kita_submit_absence` frei; ohne die Variable bleibt der Katalog die sechs Lese-Tools. Die Variable allein gewährt nie Schreibzugriff: gesendet wird nur eine vorher vorbereitete Meldung, die der private Betreiber mit `kitaplus-mcp approve` im selben Zustandsordner freigegeben hat.

`KITAPLUS_MEAL_BOOKING_TOOLS=1` (auch `true` oder `on`) ist ein unabhängiges Opt-in für die Tools `kita_prepare_meal_booking` und `kita_submit_meal_booking`; sind beide Flags gesetzt, teilen beide Abläufe das eine Freigabe-Register desselben Zustandsordners. Auch hier gewährt die Variable allein nie Schreibzugriff. Details im [Tool-Vertrag](docs/tool-schnittstelle.md).

Beispiel für einen lokalen MCP-Client (HTTP):

```json
{
  "mcpServers": {
    "kitaplus": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <Token aus der mcp-token-Datei>" }
    }
  }
}
```

Für stdio startet der Client denselben Einstieg mit `command: "node"` und den Argumenten `packages/mcp/dist/cli.js serve stdio`.

## Synthetischen MCP-Dienst starten

```sh
node packages/mcp/dist/cli.js fixture serve
```

Der Dienst ist lokal unter `http://127.0.0.1:3000/mcp` erreichbar. Das Tool `kita_test_get_original` akzeptiert `{"format":"pdf"}` oder `{"format":"docx"}`. Für stdio startet ein MCP-Client denselben Einstieg mit den Argumenten `fixture stdio`.

## Mit Docker Compose starten

Der [Compose-Stack](compose.yaml) startet den produktiven Dienst im Compose-Netz unter `http://kitaplus-mcp:3000/mcp` und veröffentlicht standardmäßig keinen Host-Port. Der Bearer-Token kommt aus einer Secret-Datei, der private Zustandsstand (Sitzung, Installationsschlüssel, Sperren) aus einem lokalen Volume unter `/data`, das der Image-Benutzer `node` besitzt und das Containerwechsel überstehen.

```sh
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token
docker compose up --build --wait
```

Das Host-Verzeichnis schützt die Token-Datei; der Containerprozess kann sie lesen. Die Anmeldung erfolgt interaktiv im Container mit demselben Volume:

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js status
```

`docker compose down --volumes` entfernt Container, Netzwerk und Zustandsvolume. Der synthetische Fixture-Dienst bleibt als expliziter Befehl verfügbar: `docker compose run --rm kitaplus-mcp fixture serve`.

### Image aus GHCR starten

GitHub Actions baut und testet das Image für `linux/amd64`. Ein erfolgreicher Lauf auf `main` veröffentlicht das geprüfte Image unter `main` und `sha-<vollständiger Commit-SHA>`. Für ein festes Deployment steht der Registry-Digest in der Zusammenfassung des Publish-Jobs. Verwende den untenstehenden Befehl mit der dort angezeigten Image-Referenz. Bei einem privaten Paket melde Docker zuvor mit einem GitHub-Zugang mit `read:packages` an. [GHCR-Anmeldung](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

```sh
KITAPLUS_IMAGE='ghcr.io/owner/repository@sha256:<digest>' docker compose up --no-build --pull always --wait
```

Für einen lokalen Entwicklungsbuild steht `docker compose up --build --wait` zur Verfügung. Den eigenständigen Container-Testlauf mit temporärem Token, Loopback-Port und explizitem Fixture-Befehl (das Image startet standardmäßig produktiv) führt `bash scripts/smoke-container.sh` aus; anschließend räumt es Container, Netzwerk und Zustandsvolume auf. Der Lauf baut für `linux/amd64` und prüft Image-Benutzer, Non-Root-Prozess und den HTTP-Schutz; auf macOS läuft er über die Docker-Versionszuordnung. Genau dieser Befehl steht auch im CI-Workflow.

## Projektstand und Planung

- [Architektur und API-Recherche](docs/README.md)
- [Dateitest und ChatGPT-Abnahme](docs/implementierung/01-machbarkeit.md)
- [Umsetzung, Infrastruktur und Review](docs/implementierung/README.md)

Dieses Projekt ist unabhängig vom Anbieter der KitaPlus-Eltern-App. [MIT-Lizenz](LICENSE)
