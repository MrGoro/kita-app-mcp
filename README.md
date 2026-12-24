# KitaPlus MCP

**Deine Kita im KI-Chat – Termine, Nachrichten und Mittagessen auf einen Blick.**

KitaPlus MCP verbindet dein KitaPlus-Elternkonto über das [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) mit KI-Assistenten wie ChatGPT. Du kannst direkt im Chat nach Informationen aus der Eltern-App fragen, ohne dich durch einzelne Ansichten klicken zu müssen. Auf Wunsch kannst du auch Abwesenheiten melden und das Mittagessen buchen oder abbestellen.

Der Server läuft selbst gehostet, z. B. auf deinem NAS, einem Heimserver oder deinem Computer. Standardmäßig ist er **nur lesend**. Änderungen sind optional und müssen persönlich bestätigt werden.

[![MIT-Lizenz](https://img.shields.io/badge/Lizenz-MIT-green)](LICENSE) [![CI](https://github.com/MrGoro/kita-app-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/MrGoro/kita-app-mcp/actions/workflows/ci.yml)

[Was kann der Server?](#funktionen) · [Demos](#in-aktion) · [Einrichtung](#einrichtung) · [Dokumentation](#dokumentation)

## Funktionen

| Funktion | Beispiel für eine Frage im Chat |
| --- | --- |
| 📅 **Termine und Schließtage** | „An welchen Tagen hat die Kita nächsten Monat geschlossen?“ |
| 💬 **Postfach und Schwarzes Brett** | „Welche neuen Nachrichten sind diese Woche angekommen? Gibt es etwas zu erledigen?“ |
| 📎 **Nachrichtenanhänge** | „Fasse den Elternbrief zusammen und berücksichtige auch den PDF-Anhang.“ |
| 🍽️ **Essensbuchungen prüfen** | „Ist das Mittagessen für die nächsten zwei Wochen bereits gebucht? Welche Tage fehlen?“ |
| 💶 **Verpflegungsguthaben** | „Reicht mein Guthaben noch für die fehlenden Mittagessen?“ |
| 🗓️ **Mittagessen buchen** (optional) | „Buche das Mittagessen für die nächste Woche.“ |
| ↩️ **Mittagessen abbestellen** (optional) | „Bestelle das Mittagessen für Freitag ab.“ |
| 🏠 **Abwesenheit melden** (optional) | „Melde mein Kind für morgen krank.“ |

Der KI-Assistent kann mehrere Abfragen kombinieren, Ergebnisse zusammenfassen und daraus beispielsweise eine Wochenübersicht oder eine Aufgabenliste erstellen. Darstellungen hängen vom jeweiligen Assistenten ab. Welche Module verfügbar sind, hängt von deiner Kita und deinem Elternkonto ab.

## In Aktion

Die folgenden Originalaufnahmen zeigen den Server in einem echten ChatGPT-Dialog. Die animierten Vorschauen laufen beschleunigt; über den jeweiligen Link gibt es die vollständige Aufnahme in Originalgeschwindigkeit.

### Mittagessen prüfen und direkt buchen

ChatGPT prüft die Buchungen für zwei Wochen und das verfügbare Guthaben. Anschließend bereitet es die Buchung vor. Erst nach Klick auf die Freigabekarte werden die einzelnen Mittagessen gebucht. Zum Schluss erstellt der Assistent eine grafische Monatsübersicht.

[![Demo: Essensstatus, Guthaben, Freigabekarte und Monatsübersicht](docs/assets/meals.gif)](docs/assets/meals.mp4)

[Vollständiges Video: Essensbuchungen (MP4)](docs/assets/meals.mp4)

### Die neueste Kita-Nachricht zusammenfassen

ChatGPT sucht die letzte Mitteilung, liest den Inhalt, ruft den Originalanhang ab und fasst zusammen, ob für die Eltern Handlungsbedarf besteht.

[![Demo: Neueste Kita-Mitteilung einschließlich PDF-Anhang abrufen](docs/assets/messages.gif)](docs/assets/messages.mp4)

[Vollständiges Video: Kita-Nachrichten (MP4)](docs/assets/messages.mp4)

## Einrichtung

Du benötigst einen Zugang zur KitaPlus-Eltern-App und einen MCP-fähigen KI-Assistenten. Entscheide, wie du den Server betreiben möchtest:

| Variante | Geeignet für |
| --- | --- |
| **Docker Compose** (empfohlen) | Dauerbetrieb auf einem Heimserver/NAS oder Computer, Anbindung an einen HTTP-Client oder ChatGPT |
| **Lokal mit Node.js** | MCP-Clients mit stdio, z. B. lokal auf dem eigenen Rechner |

### 1. Mit Docker starten

Voraussetzungen: [Docker](https://docs.docker.com/get-docker/) mit Compose, Git, OpenSSL und ein Terminal. Das Container-Image ist für `linux/amd64` ausgelegt.

```sh
git clone https://github.com/MrGoro/kita-app-mcp.git
cd kita-app-mcp

mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token

docker compose up --build --wait
```

Melde dich anschließend einmal interaktiv mit deinem Elternkonto an:

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js status
```

Du gibst E-Mail-Adresse, Passwort und bei Aufforderung den Einmalcode im Terminal ein. Passwort und Code werden verdeckt abgefragt und niemals in die Client-Konfiguration eingetragen. Die Sitzung bleibt im privaten Docker-Volume erhalten.

Der MCP-Server läuft jetzt im Compose-Netzwerk unter `http://kitaplus-mcp:3000/mcp`. Standardmäßig wird kein Host-Port veröffentlicht. Der MCP-Client benötigt den Bearer-Token aus `.local/mcp-token`.

[Ausführliche Docker-Anleitung: Port, Container-Image, Updates und Schreiboptionen](docs/docker-betrieb.md)

### 2. Mit deinem KI-Assistenten verbinden

- **ChatGPT:** Verbinde deinen privaten Server über einen Secure MCP Tunnel. Damit muss dein Heimserver nicht über einen öffentlichen Port erreichbar sein. Der [ChatGPT-Einrichtungsleitfaden](docs/mcp-betrieb.md#chatgpt-über-einen-privaten-tunnel-verbinden) beschreibt den Lesezugang und die Freigabekarten.
- **Lokale MCP-Clients:** Verbinde per Streamable HTTP oder lass den Client den Server via stdio selbst starten. [Client-Konfiguration mit Beispielen](docs/mcp-betrieb.md#lokale-mcp-clients).

Teste die Verbindung mit einer einfachen Frage:

> Welche Termine und Schließtage sind in den nächsten vier Wochen in KitaPlus eingetragen?

### 3. Optional: Änderungen erlauben

Die Leseoperationen sind sofort verfügbar. Aktivierst du eine der folgenden Optionen, kann dein Assistent auch entsprechende Aufträge vorbereiten.

| Umgebungsvariable | Ermöglicht |
| --- | --- |
| `KITAPLUS_MEAL_BOOKING_TOOLS=1` | Mittagessen buchen |
| `KITAPLUS_MEAL_CANCELLATION_TOOLS=1` | Mittagessen abbestellen |
| `KITAPLUS_ABSENCE_TOOLS=1` | Abwesenheiten melden |

Nur nach persönlicher Freigabe wird ein Auftrag ausgeführt: über das lokale Terminal oder eine sichere Bestätigungskarte in einem kompatiblen Chat. Mehrtägige Essensbestellungen (maximal sieben konkrete Tage pro Auftrag) sind über den Karten-Zugang möglich.

[Schreiboptionen in Docker aktivieren](docs/docker-betrieb.md#optionale-schreibfunktionen) · [Freigabekarten im Chat einrichten](docs/mcp-betrieb.md#native-chat-freigabe)

## Alternative: lokal mit Node.js

Installiere die in [`.node-version`](.node-version) und [`package.json`](package.json) angegebenen Node.js- und npm-Versionen (aktuell Node.js 26.14.0, npm 12.2.3).

```sh
git clone https://github.com/MrGoro/kita-app-mcp.git
cd kita-app-mcp
npm ci
npm run build
node packages/mcp/dist/cli.js login
node packages/mcp/dist/cli.js status
```

Ein typischer stdio-Client erhält folgende Konfiguration; ersetze den Pfad durch den absoluten Pfad zu deiner Installation:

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

Alternativ startest du Streamable HTTP lokal:

```sh
node packages/mcp/dist/cli.js serve http
```

Der Endpunkt ist `http://127.0.0.1:3000/mcp`. [HTTP-Konfiguration und Token](docs/mcp-betrieb.md#lokale-mcp-clients).

## Datenschutz und Grenzen

- **Dein Server, dein Konto:** Der Server ist für die private Nutzung eines Elternkontos gedacht. Sitzung und Schlüssel verbleiben in einem privaten Zustandsordner. Es gibt keinen öffentlichen Mehrbenutzer-Dienst.
- **Sicherer Standard:** Lesender Zugriff, HTTP mit Bearer-Token, keine öffentlichen Ports im mitgelieferten Compose-Stack. Verwende nur vertrauenswürdige MCP-Clients.
- **Bewusste Änderungen:** Jede Buchung, Abbestellung oder Abwesenheitsmeldung erfordert eine persönliche Bestätigung. Der Server prüft die Wirkung erneut und liest den tatsächlichen Status zurück. Bei unklarem Ausgang wiederholt er den Schreibvorgang nicht automatisch.
- **Daten im KI-Chat:** Beim Abruf werden Kita-Inhalte einschließlich ausgewählter Anhänge an deinen MCP-Client bzw. dessen KI-Dienst übergeben. Beachte dessen Datenschutz- und Nutzungsbedingungen.
- **Anhänge und KitaPlus-Module:** Originalanhänge bis 6 MiB je Datei werden unverändert bereitgestellt. Ob der Assistent ein bestimmtes Dateiformat auswerten kann, hängt von ihm ab. PIN-pflichtige oder nicht unterstützte Vorgänge musst du weiterhin in der Eltern-App erledigen.

## Dokumentation

- [Docker-Installation und Betrieb](docs/docker-betrieb.md) – Einrichtung, Container-Updates, Ports, Secrets und Fehlerbehebung
- [MCP-Clients und ChatGPT](docs/mcp-betrieb.md) – stdio, HTTP, Tunnel und direkte Freigaben im Chat
- [Verfügbare MCP-Werkzeuge](docs/tool-schnittstelle.md) – vollständiger Funktionskatalog, Parameter, Status und Grenzen
- [Sicherheit und Freigaben](docs/freigabe-f2.md) – genaue Freigabelogik und Verhalten bei unklarem Ausgang

## Lizenz und Unabhängigkeit

Dieses Projekt ist **inoffiziell** und steht in keiner Verbindung zum Anbieter der KitaPlus-Eltern-App. Die Anbindung nutzt die Schnittstellen des Eltern-App-Clients, für die keine öffentliche Entwicklerdokumentation vorliegt. Änderungen am Anbieter können den Server daher beeinträchtigen. Als Referenz diente unter anderem die MIT-lizenzierte Home-Assistant-Integration [dbl-mm/ha-kitaplus](https://github.com/dbl-mm/ha-kitaplus).

Veröffentlicht unter der [MIT-Lizenz](LICENSE).
