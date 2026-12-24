# Docker-Installation und Betrieb

Docker Compose ist der empfohlene Weg für einen dauerhaft laufenden KitaPlus-MCP-Server. Du brauchst Docker mit Compose, Git, OpenSSL, ein Terminal und ein KitaPlus-Elternkonto. Das Image unterstützt `linux/amd64`; auf ARM-Systemen benötigt der lokale Build AMD64-Emulation, und native ARM-Images stehen derzeit nicht zur Verfügung.

## Installation

```sh
git clone https://github.com/MrGoro/kita-app-mcp.git
cd kita-app-mcp
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token
docker compose up --build --wait
```

Der Container läuft als unprivilegierter Benutzer, mit schreibgeschütztem Root-Dateisystem. Der Dienst erzeugt keinen öffentlichen Host-Port. Der Ordner `.local` schützt den Token auf dem Host; die Datei muss für den Container-Benutzer lesbar sein. Erzeuge sie nur einmal und behandle sie wie ein Passwort.

### Anmelden

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js status
```

Die Anmeldung benötigt ein interaktives Terminal. Verwende die E-Mail-Adresse und das Passwort deines Elternkontos und bei Aufforderung den Einmalcode, den du von KitaPlus erhältst. Passwort und Code werden verdeckt abgefragt. Die Sitzung, Installationsschlüssel und gegebenenfalls das Freigaberegister werden im privaten Volume `kitaplus-state` unter `/data` gespeichert.

### Vorgefertigtes Container-Image nutzen

Alternativ zum lokalen Build kannst du ein geprüftes AMD64-Image aus der GitHub Container Registry beziehen. Die Release Notes nennen den Versions-Tag `vX.Y.Z` und den Image-Digest. Der Tag `latest` folgt dem auf GitHub als aktuell markierten stabilen Release.

```sh
KITAPLUS_IMAGE=ghcr.io/mrgoro/kita-app-mcp:v0.1.0 docker compose up --no-build --pull always --wait
```

Die Registry-Sichtbarkeit ist unabhängig von der Repository-Sichtbarkeit. Bei einem privaten Paket erfordert der Abruf eine [GHCR-Anmeldung](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry). Für Entwicklungsstände gibt es `main` und `sha-<vollständiger Commit-SHA>`. Halte den gewählten Tag oder Digest und den Quellstand für weitere Compose-Befehle konsistent (z. B. über `KITAPLUS_IMAGE` in einer lokalen `.env`).

Der Workflow **Release Docker image** startet beim Veröffentlichen eines stabilen GitHub-Releases. Er setzt eine erfolgreiche CI auf `main` für den Release-Commit voraus und übernimmt dessen per `sha-…` bereitgestelltes Image. Falls das Release vor Abschluss der CI veröffentlicht wurde, kann der Workflow danach mit dem Release-Tag manuell gestartet werden.

## Verbindung zum MCP-Client

Der Standard-Endpunkt im Compose-Netz ist `http://kitaplus-mcp:3000/mcp`. Der Client schickt bei jedem Aufruf den Header `Authorization: Bearer <Token>` mit dem Inhalt der Datei `.local/mcp-token`.

Wenn der Client oder Tunnel-Client auf demselben Host außerhalb von Docker läuft, lege im Repository eine lokale Datei `compose.override.yaml` an:

```yaml
services:
  kitaplus-mcp:
    ports:
      - "127.0.0.1:3000:3000"
```

```sh
docker compose up -d --wait
curl http://127.0.0.1:3000/healthz
```

Damit ist der Dienst unter `http://127.0.0.1:3000/mcp` ausschließlich vom Host erreichbar. Verwende keine öffentliche Portfreigabe. Der Healthcheck bestätigt nur, dass der Server läuft, nicht dass die KitaPlus-Sitzung gültig ist. Prüfe dafür `status`.

Für die eigentliche Einbindung siehe [MCP-Clients und ChatGPT](mcp-betrieb.md).

## Optionale Schreibfunktionen

Ohne weitere Konfiguration stehen nur Lesewerkzeuge zur Verfügung. Ergänze bei Bedarf deine lokale `compose.override.yaml` (mit eventuell bereits vorhandener Portfreigabe):

```yaml
services:
  kitaplus-mcp:
    environment:
      KITAPLUS_MEAL_BOOKING_TOOLS: "1"
      KITAPLUS_MEAL_CANCELLATION_TOOLS: "1"
      KITAPLUS_ABSENCE_TOOLS: "1"
```

Entferne die Zeilen der Funktionen, die du nicht aktivieren möchtest. Starte den Dienst mit `docker compose up -d --wait` neu.

### Persönliche Bestätigung im Terminal

Der KI-Assistent bereitet den Auftrag vor und nennt die `action_ref`. Gib die Referenz aus dem Auftrag im Terminal ein:

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js approve --ref 'ACTION_REF_HIER'
```

Kontrolliere die angezeigte Wirkung und antworte mit `Ja` oder `Nein`. Nach deiner Freigabe kann der Assistent den geprüften Auftrag ausführen.

### Persönliche Bestätigung im Chat

Für einen kompatiblen, vertrauenswürdigen Host kann ein separater Zugang mit Bestätigungskarte aktiviert werden. Erzeuge einen **zweiten** Schlüssel (nicht den Lese-Token):

```sh
openssl rand -hex 32 > .local/confirmation-token
chmod 644 .local/confirmation-token
```

Ergänze die bestehende Override-Datei z. B. wie folgt. Dieses Beispiel aktiviert alle drei Schreibfunktionen und den lokalen Port für einen Tunnel-Client auf dem Host:

```yaml
services:
  kitaplus-mcp:
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      KITAPLUS_MEAL_BOOKING_TOOLS: "1"
      KITAPLUS_MEAL_CANCELLATION_TOOLS: "1"
      KITAPLUS_ABSENCE_TOOLS: "1"
      KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE: /run/secrets/confirmation_token
    secrets:
      - confirmation_token
secrets:
  confirmation_token:
    file: .local/confirmation-token
```

```sh
docker compose up -d --wait
```

Der zusätzliche Endpunkt `http://127.0.0.1:3000/mcp/confirmation` verwendet ausschließlich den zweiten Schlüssel. Er ist nur für den autorisierten Host gedacht. [ChatGPT mit Freigabekarte konfigurieren](mcp-betrieb.md#native-chat-freigabe).

## Updates und Fehlerbehebung

| Situation | Vorgehen |
| --- | --- |
| Lokalen Build aktualisieren | `git pull --ff-only`, dann `docker compose up --build --wait`. |
| Registry-Image aktualisieren | Mit dem gleichen `KITAPLUS_IMAGE` wie bei der Installation `docker compose up --no-build --pull always --wait` ausführen. |
| Sitzung ist abgelaufen | Erneut `docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login` ausführen. |
| Dienst stoppen oder wieder starten | `docker compose stop` / `docker compose up -d --wait`. Das Volume bleibt erhalten. |
| Dienst nicht erreichbar | `docker compose ps`, ggf. `docker compose logs kitaplus-mcp`; Port, Netzwerk und Token prüfen. Keine privaten Daten oder Schlüssel in Logs oder Screenshots teilen. |
| Ein Auftrag hat einen unklaren Ausgang | In KitaPlus den tatsächlichen Stand kontrollieren. Nicht erneut senden und das Auftragsbuch nicht löschen. Bei einer Sperre die Eltern-App verwenden. [Details](freigabe-f2.md). |
| Bearer-Token kompromittiert | Betroffene Secret-Datei mit neuem Zufallswert ersetzen, Container neu erstellen (`docker compose up -d --force-recreate --wait`) und den Client bzw. Tunnel umstellen. |
| Berechtigungsfehler | Privaten Zustandsordner (0700, kein Symlink) und Lesbarkeit der Secret-Dateien für den Container-Benutzer prüfen. |

Containerwechsel und `docker compose down` erhalten das Volume. **Nicht `docker compose down --volumes` zur normalen Fehlerbehebung verwenden:** Das löscht Sitzung, Installationsschlüssel und Freigabejournal. Prüfe vor einem bewusst durchgeführten vollständigen Entfernen alle noch offenen Schreibvorgänge in der Eltern-App.

## Konfiguration im Überblick

| Variable | Verwendung |
| --- | --- |
| `KITAPLUS_IMAGE` | Image für den Compose-Stack |
| `KITAPLUS_BIND_HOST` / `KITAPLUS_PORT` | Bindung und Port, im Container standardmäßig `0.0.0.0:3000` |
| `KITAPLUS_MCP_HOSTS` | Zusätzliche zugelassene HTTP-Hostnamen, im Stack `kitaplus-mcp` |
| `KITAPLUS_MCP_TOKEN_FILE` | Lese-/Standard-Bearer-Token (Compose-Secret) |
| `KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE` | Separater Host-Token für Bestätigungskarten |
| `KITAPLUS_STATE_DIR` | Privater Zustand, im Image `/data` |
| `KITAPLUS_INSTALLATION_KEY_FILE` | Optionaler Pfad zum persistenten privaten Installationsschlüssel |
| `KITAPLUS_ABSENCE_TOOLS` / `KITAPLUS_MEAL_BOOKING_TOOLS` / `KITAPLUS_MEAL_CANCELLATION_TOOLS` | Unabhängig aktivierbare Schreibfunktionen |

[Zur Dokumentationsübersicht](README.md)
