# KitaPlus MCP

Ein unabhängiges TypeScript-Projekt für die KitaPlus-Eltern-App. Es liest Termine, Schließtage, Postfach, Schwarzes Brett, Originalanhänge, Essensbuchungen und Guthaben. Optional kannst du Abwesenheiten melden sowie einzelne Mahlzeiten buchen oder abbestellen. API-Client und MCP-Server liegen in zwei npm-Workspaces. Der Server unterstützt Streamable HTTP und stdio.

**Wichtig:** Dies ist ein inoffizielles Projekt ohne Anbieterbezug. KitaPlus veröffentlicht keine Entwicklerdokumentation für den Eltern-Zugang; der Zugang orientiert sich am öffentlichen App-Client und einer MIT-lizenzierten Home-Assistant-Referenz ([Recherche](docs/recherche.md), [API-Referenz](docs/kitaplus-api.md)). Das Verhalten kann sich ohne Ankündigung ändern. Alle Beispiele in der Dokumentation sind generisch und enthalten keine Familien- oder Kontodaten. Lizenz: [MIT](LICENSE).

## Einrichten und prüfen

Die Node-Version steht in [`.node-version`](.node-version), die npm-Version unter `packageManager` in [`package.json`](package.json).

```sh
npm install --global "$(node -p "require('./package.json').packageManager")"
npm ci
npm run typecheck
npm test
```

`npm test` kompiliert beide Workspaces und prüft Client, Fachdienste und MCP-Transport mit synthetischen Daten (der Terminaltest verwendet `python3`). Den echten MCP-Client-Test gegen die synthetischen Originaldateien führt `npm run verify:originals` aus; `npm run verify:originals:large` ergänzt ein größeres PDF über `pdfunite` aus Poppler. Fixture- und Live-Abnahme sind bewusst getrennt – dazu [MCP-Betrieb](docs/mcp-betrieb.md#abnahme-fixture-und-live-sind-getrennt).

## Anmelden und lokal lesen

Alle Befehle laufen über das CLI `packages/mcp/dist/cli.js` (nach `npm ci` und Build; im Workspace-Link auch als `kitaplus-mcp`). Der private Zustandsordner liegt plattformüblich unter `~/Library/Application Support/kitaplus-mcp` (macOS) bzw. `$XDG_STATE_HOME/kitaplus-mcp` (Linux, Standard `~/.local/state`) und enthält Sitzung, Installationsschlüssel und Diensttoken. `--state-dir DIR` oder `KITAPLUS_STATE_DIR` legt ihn frei.

```sh
node packages/mcp/dist/cli.js login     # E-Mail, Passwort und Einmalcode interaktiv und verdeckt
node packages/mcp/dist/cli.js status    # Sitzungsstatus ohne Zugangsdaten
```

Passwort und Einmalcode werden nur interaktiv abgefragt, niemals als Argument, Umgebungsvariable oder Ausgabe. Ohne Terminal bricht `login` ab. Eine abgelaufene oder abgewiesene Sitzung meldet `status`; die Erneuerung erfolgt mit demselben Befehl `login`.

Lesen über das CLI (dieselben Dienste und Projektionen wie die MCP-Tools):

```sh
node packages/mcp/dist/cli.js events --from 2026-12-01 --to 2026-12-31
node packages/mcp/dist/cli.js messages --query "<Suchbegriff>" --source all --limit 20
node packages/mcp/dist/cli.js message --ref <message_ref aus messages>
node packages/mcp/dist/cli.js attachment download --message-ref <ref> --attachment-ref <ref> --out ~/Downloads/bericht.pdf
```

## Produktiven MCP-Dienst starten

```sh
node packages/mcp/dist/cli.js serve http     # Streamable HTTP auf 127.0.0.1:3000
node packages/mcp/dist/cli.js serve stdio    # derselbe Katalog über stdio
```

Der Standardkatalog sind die **sechs Lesewerkzeuge** `kita_list_events`, `kita_find_messages`, `kita_get_message`, `kita_get_attachment`, `kita_list_meal_bookings` und `kita_get_meal_balance`. Jeder `POST /mcp` braucht den Bearer-Token aus `KITAPLUS_MCP_TOKEN_FILE` oder ohne diese Variable aus der Datei `mcp-token` im Zustandsordner (beim ersten Start erzeugt, Rechte 0600). Der Dienst bindet standardmäßig nur an Loopback; `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT` und `KITAPLUS_MCP_HOSTS` (kommagetrennte erlaubte `Host`-Werte) steuern das. `/healthz` und `/readyz` antworten ohne Token und ohne Kontodaten.

Beispiel für einen lokalen MCP-Client (HTTP, generisch):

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

## Optionale Schreib-Tools

Die folgenden Opt-ins aktivieren jeweils einen Schreibablauf. Ohne die Flags bleiben sechs Lesewerkzeuge verfügbar.

- `KITAPLUS_ABSENCE_TOOLS=1` (auch `true` oder `on`): `kita_prepare_absence` und `kita_submit_absence`.
- `KITAPLUS_MEAL_BOOKING_TOOLS=1` (gleiche Werte, unabhängiges Opt-in): `kita_prepare_meal_booking` und `kita_submit_meal_booking`.

- `KITAPLUS_MEAL_CANCELLATION_TOOLS=1` schaltet die Vorbereitung und Ausführung einer Einzel-Abbestellung frei.

Die Abläufe verwenden dasselbe Freigaberegister (`approvals.sqlite`). Bei `/mcp` und stdio wird ein vorbereiteter Auftrag lokal freigegeben.

```sh
node packages/mcp/dist/cli.js approve --ref <action_ref aus prepare>
```

`approve` verlangt ein echtes Terminal (stdin **und** stdout sind TTY) und denselben privaten Zustandsordner wie der sendende Dienst – im Container denselben Volume (siehe [Docker-Betrieb](docs/docker-betrieb.md)). Nur die explizite Antwort `Ja` gibt frei; `Nein` lehnt ab; alles andere lässt den Auftrag offen. Der vollständige Ablauf, die Regel bei unklarem Ausgang (kein Wiederholen, Übergabe an die Eltern-App) und die Security-Grenzen stehen im [Tool-Vertrag](docs/tool-schnittstelle.md) und in der [Freigabegrenze F2](docs/freigabe-f2.md).

Für die Freigabe direkt im Chat gibt es den separaten HTTP-Endpunkt `/mcp/confirmation`. Er verwendet eine MCP-Apps-Karte und einen eigenen, nur dem vertrauenswürdigen Host zugänglichen Schlüssel. [Chat-Zugang konfigurieren](docs/mcp-betrieb.md#native-chat-freigabe)

## Synthetischen MCP-Dienst starten

```sh
node packages/mcp/dist/cli.js fixture serve    # http://127.0.0.1:3000/mcp
node packages/mcp/dist/cli.js fixture stdio
```

Der Fixture-Dienst kennt kein Konto und nur das synthetische Tool `kita_test_get_original` mit `{"format":"pdf"}` oder `{"format":"docx"}`. Er dient der Transport- und Dateiprüfung ohne echte Daten.

## Mit Docker Compose starten

Der [Compose-Stack](compose.yaml) startet den produktiven Dienst im Compose-Netz unter `http://kitaplus-mcp:3000/mcp` und veröffentlicht standardmäßig keinen Host-Port. Der Bearer-Token kommt aus einer Secret-Datei, der private Zustandsstand aus einem lokalen Volume unter `/data`, das der Image-Benutzer `node` besitzt und Containerwechsel übersteht.

```sh
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token
docker compose up --build --wait
```

Die Anmeldung erfolgt interaktiv im Container mit demselben Volume – dadurch gilt dieselbe Freigabegrenze für Schreib-Tools:

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js status
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js approve --ref <action_ref>
```

`docker compose down --volumes` entfernt Container, Netzwerk und Zustandsvolume (Sitzung und Auftragsbuch sind dann weg). Der synthetische Fixture-Dienst bleibt ein expliziter Befehl: `docker compose run --rm kitaplus-mcp fixture serve`.

### Image aus GHCR starten

GitHub Actions baut und testet das Image für `linux/amd64`. Ein erfolgreicher Lauf auf `main` veröffentlicht das geprüfte Image unter `main` und `sha-<vollständiger Commit-SHA>`; der Registry-Digest steht in der Zusammenfassung des Publish-Jobs. Bei einem privaten Paket meldet Docker zuvor mit einem GitHub-Zugang mit `read:packages` an. [GHCR-Anmeldung](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

```sh
KITAPLUS_IMAGE='ghcr.io/owner/repository@sha256:<digest>' docker compose up --no-build --pull always --wait
```

Den eigenständigen Container-Testlauf mit temporärem Token, Loopback-Port und explizitem Fixture-Befehl führt `bash scripts/smoke-container.sh` aus; anschließend räumt es Container, Netzwerk und Zustandsvolume auf. Genau dieser Befehl steht auch im [CI-Workflow](.github/workflows/ci.yml).

## Weiterführende Dokumentation

- [Dokumentübersicht](docs/README.md) – aktuelle Guides und historische Recherche
- [Tool-Vertrag und Sicherheit](docs/tool-schnittstelle.md) – Eingaben, Defaults, Status, Fehler und write-Grenzen
- [MCP-Betrieb](docs/mcp-betrieb.md) – Transporte, Clients, ChatGPT, Fixture- und Live-Abnahme
- [Docker-Betrieb, Veröffentlichung und Recovery](docs/docker-betrieb.md)
- [Lokale Freigabegrenze (F2)](docs/freigabe-f2.md)

Dieses Projekt ist unabhängig vom Anbieter der KitaPlus-Eltern-App. [MIT-Lizenz](LICENSE)
