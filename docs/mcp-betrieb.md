# MCP-Clients und ChatGPT verbinden

KitaPlus MCP unterstützt zwei MCP-Transporte. Du benötigst eine eingerichtete und angemeldete Installation (siehe [Quickstart](../README.md#einrichtung)).

| Transport | Einsatz |
| --- | --- |
| **stdio** | Der lokale MCP-Client startet den Server als Prozess. Kein HTTP-Port erforderlich. |
| **Streamable HTTP** | Dauerbetrieb, etwa in Docker, und Anbindung eines privaten Secure MCP Tunnels. |

## Lokale MCP-Clients

### stdio

Beispiel für einen Client, der die übliche `mcpServers`-Konfiguration unterstützt. Ersetze den absoluten Installationspfad und stelle sicher, dass der Client das passende Node.js findet (bei Bedarf absoluter Pfad zum Node-Binary).

```json
{
  "mcpServers": {
    "kitaplus": {
      "command": "node",
      "args": ["/absoluter/pfad/kita-app-mcp/packages/mcp/dist/cli.js", "serve", "stdio"]
    }
  }
}
```

Der Server verwendet den privaten Zustandsordner des Benutzers, unter dem der Client läuft. Falls du bei der Anmeldung einen eigenen mit `--state-dir` oder `KITAPLUS_STATE_DIR` gewählten Pfad verwendet hast, verwende unbedingt denselben auch für den Server. Schreiboptionen können über die vom Client übergebene Umgebung aktiviert werden.

### Streamable HTTP

Starte bei einer Node.js-Installation den HTTP-Dienst mit:

```sh
node packages/mcp/dist/cli.js serve http
```

Bei einer Docker-Installation läuft er von Anfang an. Für Zugriff außerhalb des Compose-Netzes siehe [lokaler Port](docker-betrieb.md#verbindung-zum-mcp-client).

Ein typisches Client-Profil sieht so aus (die genaue Konfigurationssyntax unterscheidet sich je Client):

```json
{
  "mcpServers": {
    "kitaplus": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer TOKEN_HIER"
      }
    }
  }
}
```

Ersetze `TOKEN_HIER` durch den MCP-Token, nicht durch dein KitaPlus-Passwort. Bei Docker ist das der Inhalt von `.local/mcp-token`. Bei der lokalen Node.js-Installation legt `serve http` standardmäßig eine Datei `mcp-token` im privaten Zustandsordner an:

- macOS: `~/Library/Application Support/kitaplus-mcp`
- Linux: `$XDG_STATE_HOME/kitaplus-mcp` bzw. `~/.local/state/kitaplus-mcp`
- Alternativ: der explizit mit `KITAPLUS_STATE_DIR` oder `--state-dir` gesetzte Ort.

Wenn `KITAPLUS_MCP_TOKEN_FILE` gesetzt ist, wird der Token daraus geladen. Halte die Client-Konfiguration bzw. ein vom Client unterstütztes Secret-Management privat.

## ChatGPT über einen privaten Tunnel verbinden

Mit einem [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) kannst du ChatGPT mit deinem privaten, selbst betriebenen Server verbinden, ohne einen eingehenden Port im Internet freizugeben. Voraussetzungen sind die Berechtigung für eigene MCP-Plugins in ChatGPT und die erforderlichen OpenAI-Platform-Tunnelrechte. Die Verfügbarkeit hängt vom Konto bzw. Workspace ab.

### 1. Privaten MCP-Server vorbereiten

Starte den KitaPlus MCP-Server und melde dich an. Wenn der Tunnel-Client auf demselben Host außerhalb von Docker läuft, aktiviere nur den [Loopback-Port](docker-betrieb.md#verbindung-zum-mcp-client) (`127.0.0.1:3000`). Der Tunnel-Client muss den laufenden MCP-Server erreichen können.

### 2. OpenAI-Tunnel anlegen

- Erstelle in den [Platform-Tunnel-Einstellungen](https://platform.openai.com/settings/organization/tunnels) einen Tunnel für deinen ChatGPT-Workspace, oder verwende einen passenden bestehenden Tunnel.
- Erstelle bzw. verwende einen auf die Tunnel-Laufzeit beschränkten API-Key (OpenAI: Tunnels Read + Use). Zum Anlegen des Tunnels selbst sind Read + Manage erforderlich.
- Installiere den [offiziellen tunnel-client](https://github.com/openai/tunnel-client/releases/latest) für dein System. Details zur Einrichtung und den Berechtigungen findest du in der [offiziellen Tunnel-Dokumentation](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).

### 3. Tunnel-Client starten

Kopiere das vorbereitete [Tunnel-Profil](../examples/tunnel-client.yaml) in den privaten Konfigurationsordner des Tunnel-Clients (z. B. `~/.config/tunnel-client/kitaplus.yaml`). Standardmäßig verweist es auf `http://127.0.0.1:3000/mcp`. Läuft dein Tunnel-Client im selben privaten Docker-Netz, kannst du die URL stattdessen auf `http://kitaplus-mcp:3000/mcp` setzen.

Beispiel für die Einrichtung auf dem Docker-Host, aus dem Repository-Verzeichnis:

```sh
mkdir -p ~/.config/tunnel-client
cp examples/tunnel-client.yaml ~/.config/tunnel-client/kitaplus.yaml
chmod 600 ~/.config/tunnel-client/kitaplus.yaml

# Die Tunnel-ID und den API-Key in der privaten Laufzeitumgebung setzen,
# z. B. über eine sichere Eingabe oder den Secret-Store deines Hosts.
# CONTROL_PLANE_TUNNEL_ID=...
# CONTROL_PLANE_API_KEY=...
export CONTROL_PLANE_TUNNEL_ID CONTROL_PLANE_API_KEY
export KITAPLUS_MCP_AUTHORIZATION="Bearer $(cat .local/mcp-token)"

tunnel-client doctor --profile kitaplus --explain
tunnel-client run --profile kitaplus
```

Die Variablen `CONTROL_PLANE_TUNNEL_ID` und `CONTROL_PLANE_API_KEY` müssen exportiert sein, bevor du den Tunnel-Client startest. Der API-Key darf nicht in Befehlsargumenten, Chat, Logs oder im YAML-Profil stehen. Bei einer Node.js-Installation ersetzt du den Pfad zur Token-Datei durch den tatsächlichen lokalen Pfad.

Der Tunnel-Client muss für die Tool-Erkennung und für spätere Aufrufe gestartet bleiben. Prüfe, dass seine Statusmeldung einen verbundenen Tunnel anzeigt. Die Profil-Konfiguration ist auch in der [tunnel-client-Dokumentation](https://github.com/openai/tunnel-client/blob/master/docs/configuration.md) beschrieben.

### 4. In ChatGPT hinzufügen

Öffne [ChatGPT Plugins](https://chatgpt.com/plugins) im Browser:

1. Öffne **Plugins** und wähle **Benutzerdefinierten MCP-Server hinzufügen** (über die Plus-Schaltfläche).
2. Vergib einen Namen, z. B. „KitaPlus“, und eine passende Beschreibung.
3. Wähle als Verbindung **Tunnel** und den zuvor erstellten Tunnel.
4. Wähle für dieses Tunnel-Profil keine zusätzliche Plugin-Authentifizierung, sofern die Workspace-Richtlinie das zulässt. Der Bearer-Header zum eigenen MCP-Server wird bereits serverseitig vom privaten Tunnel-Client gesetzt. Nutze den Tunnel nur für den autorisierten Workspace; eine KitaPlus-Anmeldung durch ChatGPT ist nicht erforderlich.
5. Erstelle das private Plugin, überprüfe die erkannten Werkzeuge und installiere es.
6. Starte einen neuen Chat, aktiviere das Plugin und frage beispielsweise nach den nächsten Schließtagen.

Die genauen UI-Bezeichnungen können sich ändern. [Offizielle Anleitung zum Verbinden eines ChatGPT-Plugins](https://developers.openai.com/plugins/deploy/connect-chatgpt).

## Native Chat-Freigabe

Wenn dein Client MCP-Apps-Bestätigungskarten unterstützt, kannst du Änderungen direkt im Chat bestätigen, wie in der [Demo zur Essensbuchung](../README.md#mittagessen-prüfen-und-direkt-buchen).

Der Bestätigungspfad ist optional und **nicht** der normale MCP-Endpunkt. Er benötigt mindestens eine der Schreiboptionen und einen zweiten, separaten Host-Token. Nur der vertrauenswürdige Host bzw. dessen Gateway soll diesen Schlüssel besitzen; der Schlüssel gehört nicht in eine Chatnachricht oder in öffentliche Konfigurationen.

Die Karte zeigt die deutsche Vorschau und nach der Entscheidung das Ergebnis. Der Chat erhält einen Verweis auf die Karte. Der technische Zwischenstatus und die Vorschau werden als Kartenmetadaten übergeben.

### 1. Schreibfunktionen und Host-Token aktivieren

Bei Docker folge der [Compose-Konfiguration für die Bestätigungskarte](docker-betrieb.md#persönliche-bestätigung-im-chat).

Bei lokaler Node.js-Installation kannst du die gewünschten Flags und eine neue private Token-Datei in der Umgebung des HTTP-Servers setzen:

```sh
mkdir -p .local
chmod 700 .local
(umask 077; openssl rand -hex 32 > .local/confirmation-token)

export KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE="$PWD/.local/confirmation-token"
export KITAPLUS_MEAL_BOOKING_TOOLS=1
# Optional: KITAPLUS_MEAL_CANCELLATION_TOOLS=1 und KITAPLUS_ABSENCE_TOOLS=1
node packages/mcp/dist/cli.js serve http
```

Der Schlüssel muss getrennt vom Standard-Bearer-Token sein und mindestens 43 Base64url-Zeichen lang sein; `openssl rand -hex 32` genügt.

### 2. Tunnel auf den Bestätigungspfad umstellen

Ändere im privaten Tunnel-Profil unter `mcp.server_urls` die URL zu `http://127.0.0.1:3000/mcp/confirmation` (bzw. innerhalb des Compose-Netzes `http://kitaplus-mcp:3000/mcp/confirmation`). Die Header-Konfiguration bleibt `Authorization: env:KITAPLUS_MCP_AUTHORIZATION`; ihr Wert ist jetzt der **Host-Token**, nicht der Standard-Token.

Für Docker und das lokale Beispiel aus dem Repository:

```sh
export KITAPLUS_MCP_AUTHORIZATION="Bearer $(cat .local/confirmation-token)"
tunnel-client run --profile kitaplus
```

Beende vorher den bisherigen Tunnel-Client. Aktualisiere die Tool-Erkennung deines privaten Plugins bzw. verbinde es neu. Der Bestätigungspfad liefert auch die Lesefunktionen, zusätzlich die direkt freigabefähigen Werkzeuge für die aktivierten Optionen.

### 3. Einen Auftrag im Chat freigeben

Frage beispielsweise: „Bereite die Buchung des Mittagessens für den nächsten bestellbaren Tag vor.“ Es erscheint eine Karte mit der geprüften Wirkung. Prüfe Kind, Tag, Preis bzw. Zeitraum und bestätige oder lehne ausdrücklich ab. Erst dann darf der Server schreiben. Mehrere Essenstage werden einzeln ausgeführt und rückgelesen; die Karte zeigt den Status pro Tag.

Schließe bei einer Fehlermeldung oder einer unklaren Entscheidung nicht auf eine erfolgreiche Buchung. Prüfe stattdessen den tatsächlichen Status in KitaPlus. Ein Auftrag wird bei unklarem Ausgang nicht automatisch wiederholt. [Freigabe- und Sicherheitsgrenzen](freigabe-f2.md).

## Anhänge im KI-Assistenten

Der Server liefert die Originaldatei (bis 6 MiB je Anhang) unverändert als eingebettete MCP-Ressource. Der Client muss Binärdaten bzw. den jeweiligen Dateityp verarbeiten können. Die Demo zeigt, wie ChatGPT einen PDF-Anhang abruft und in einer Zusammenfassung berücksichtigt; eine allgemeine Garantie für alle Formate, Größen, Clients oder Oberflächen folgt daraus nicht. Bei Problemen kannst du die Originaldatei direkt in der KitaPlus-App öffnen.

## Betrieb und Sicherheit

- Der HTTP-Server bindet standardmäßig an Loopback (`127.0.0.1:3000`). Die Compose-Konfiguration bindet im Container an alle Interfaces, veröffentlicht aber standardmäßig keinen Port.
- Alle MCP-Aufrufe benötigen einen Bearer-Token, der Host-Header wird geprüft und Browser-Origins werden abgelehnt. `GET /healthz` und `GET /readyz` enthalten keine privaten Daten und prüfen nicht deine KitaPlus-Anmeldung.
- Die Umgebungsvariablen `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT` und `KITAPLUS_MCP_HOSTS` (zusätzliche, kommagetrennte zugelassene Hostnamen) steuern die HTTP-Erreichbarkeit. Veröffentliche den Server nicht direkt im Internet. Für eine öffentliche, mehrbenutzerfähige Installation wäre eine zusätzliche sichere Authentifizierung und Kontentrennung erforderlich, die der Server nicht bereitstellt.
- Der Dienst überträgt Kita-Daten an den autorisierten MCP-Client. Vertraue nur Clients und Hosts, deren Datenschutz und Sicherheitsmodell du akzeptierst.
- Eine abgelaufene Sitzung wird durch den CLI-Befehl `login` erneuert, im gleichen Zustandsordner wie der Server. Du brauchst dafür ein interaktives Terminal.

## Fehlerbehebung

| Problem | Prüfen |
| --- | --- |
| Keine Werkzeuge sichtbar | Läuft der HTTP-/stdio-Server, ist der Tunnel verbunden, ist der Endpunkt korrekt und das Plugin installiert? |
| HTTP 401 | Richtiger Bearer-Token des gewählten Pfads? Die beiden Token sind nicht austauschbar. |
| HTTP-Zugriff blockiert | Hostname in der Allowlist und keine Browser-Origin; der Server ist für MCP-Clients, nicht zum direkten Öffnen im Browser gedacht. |
| `reauth_required` | `login` erneut im gleichen Zustandsordner ausführen. |
| Keine Freigabekarte | Schreiboptionen aktiviert und `/mcp/confirmation` mit dem separaten Host-Token verbunden? Unterstützt der Client MCP-Apps-Karten? |
| Anhänge lassen sich nicht lesen | Dateigröße und Host-Unterstützung prüfen; Original bei Bedarf in der KitaPlus-App öffnen. |

[Werkzeugreferenz](tool-schnittstelle.md) · [Docker-Installation](docker-betrieb.md) · [Dokumentationsübersicht](README.md)
