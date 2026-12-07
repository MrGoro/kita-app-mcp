# P1/I1 – Originaldateien im privaten ChatGPT-Test

Stand 7. Dezember 2026. Dieser Befund ergänzt [P1](02-erste-version.md#p1--originaldateien-im-laufenden-chat) und [I1](03-infrastruktur.md#i1--privater-chatgpt-test-mit-synthetischen-dateien). Der lokale Transport ist bytegenau geprüft. Die Prüfung in ChatGPT Web und mobil ist **offen**, weil in der Ausführungsumgebung kein autorisierter Testtunnel-Zugang vorhanden war. Es wurden keine echten Kontodaten, produktiven Secrets oder öffentlichen Ports verwendet.

## 1. Geprüfter Quellenstand

Am 7. Dezember 2026 geprüft:

- [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels): ausgehender HTTPS-Pfad über `tunnel-client`, kein eingehender Port. Standardgrenzen: 10 MiB pro serialisierter Anfrage/Antwort einschließlich Hülle, 120 Sekunden pro Anfrage, 600 Anfragen pro Minute. Tunnel-Erstellung braucht Tunnels **Read + Manage**, Laufzeit und Plugin-Auswahl **Read + Use**. Der Tunnel muss der Ziel-Organisation und dem ChatGPT-Workspace zugeordnet sein.
- [ChatGPT-Plugin verbinden](https://developers.openai.com/plugins/deploy/connect-chatgpt): unter [ChatGPT Plugins](https://chatgpt.com/plugins) **Add custom MCP server**, Verbindung **Tunnel**, Plugin installieren und in einem neuen Chat über `@` auswählen.
- [Custom MCP Server](https://developers.openai.com/api/docs/guides/custom-mcp-server): Einrichtung im Web; Workspace-Regeln und Lockdown gelten. Tool-Aufrufe und Ergebnisse sind in den Tool-Details sichtbar.
- [Tool-Ergebnisse](https://developers.openai.com/plugins/reference#tool-results): `content` und `structuredContent` werden an das Modell und die Komponente übergeben; `_meta` wird nur an die Komponente ausgeliefert.
- [OpenAI MCP Extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#uiupdate-model-context-extensions): `ui/update-model-context` unterstützt eingebettete Ressourcen. Web und Android sind laut Plattformtabelle unterstützt, iOS mit Einschränkung bei Thumbnails. File-Entrypoints und File-Resources sind auf Web und mobil **nicht** unterstützt.
- [tunnel-client-Konfiguration](https://github.com/openai/tunnel-client/blob/master/docs/configuration.md): statische MCP-Header wie `Authorization` können per `env:` oder `file:` referenziert werden; `mcp.oauth_discovery: disabled` ist für einen statischen Dienstschlüssel vorgesehen.

Die Dateikanäle sind damit getrennt zu bewerten: Ein sichtbarer Anhang, eine Vorschau oder ein Download belegt noch nicht, dass das Modell die Datei im Gespräch verwendet. Die App-Brücke ist nur der Rückfallweg, wenn der direkte Ressourcenblock nachweislich scheitert.

## 2. Lokaler Nachweis

Ausgangspunkt ist der bestehende Fixture-Stand (`a82ca05` oder Nachfolger). Das Tool `kita_test_get_original` liefert die beiden Dateien aus `packages/mcp/fixtures` als eingebettete Ressource im Feld `content[].resource.blob`. Die Prüfwerte stehen ausschließlich in den Dateien; Tool-Name, Beschreibung, Schema und `structuredContent` enthalten sie nicht.

```sh
npm ci
npm run build
npm run verify:originals
```

Beobachtetes Ergebnis mit Node.js 26.14.0 und dem offiziellen `@modelcontextprotocol/client`:

| Transport | Format | Bytes | SHA-256 | Antwortkanal | MCP-Antwort |
|---|---|---:|---|---|---:|
| stdio | PDF | 17.839 | `e2dfb138b534d1d6fac9a2f85707b5e63a10a41a4da6b4abc8fe93fee4b2dd9c` | `content[0].resource.blob` | 24.038 B |
| Streamable HTTP (SDK) | PDF | 17.839 | `e2dfb138b534d1d6fac9a2f85707b5e63a10a41a4da6b4abc8fe93fee4b2dd9c` | `content[0].resource.blob` | 24.038 B |
| stdio | DOCX | 36.926 | `e96c2747ad41096c5ba8c21e92ff3e5361268077082c71946d776450fb896899` | `content[0].resource.blob` | 49.600 B |
| Streamable HTTP (SDK) | DOCX | 36.926 | `e96c2747ad41096c5ba8c21e92ff3e5361268077082c71946d776450fb896899` | `content[0].resource.blob` | 49.600 B |

Die exakte HTTP-JSON-RPC-Antwort wurde zusätzlich roh gemessen: 24.038 B für PDF und 49.600 B für DOCX. Beide liegen deutlich unter 10 MiB. Die Messung umfasst die HTTP-JSON-RPC-Antwort; Tunnelhülle und Header kommen im Host-Pfad hinzu. Die 10-MiB-Grenze gilt für die vollständige serialisierte Hülle. Dateiname, MIME-Typ, Größe und dekodierte Bytes stimmen in beiden Transporten mit der Quelldatei überein. `structuredContent` enthält nur `filename`, `mimeType` und `size`.

Der Prüfpfad führt keine neue direkte Abhängigkeit ein. Er nutzt Node.js-Bordmittel und die bereits vorhandenen MCP-Pakete. Am 7. Dezember 2026 waren `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node` 2.1.2, `@modelcontextprotocol/client` 2.4.0, Zod 4.6.7, TypeScript 7.0.2 und `@types/node` 26.6.11 die aktuellen stabilen npm-Releases; Abweichungen sind nicht erforderlich.

### Größeres Original

```sh
npm run verify:originals:large
```

Das Kommando erzeugt außerhalb des Repositories eine temporäre Kopie des Fixture-Pakets, fügt 350 Kopien des vorhandenen dreiseitigen PDFs zusammen (1.050 Seiten) und prüft denselben Toolpfad. Es benötigt `pdfunite` aus Poppler. Beobachteter Lauf; Dateigröße und Antwort können durch PDF-Zeitstempel um wenige Bytes variieren:

| Merkmal | Wert |
|---|---|
| Dateigröße | 6.101.714 B (Beispiellauf) |
| Base64 | 8.135.620 Zeichen |
| MCP-Antwort | 8.135.872 B (Beispiellauf) |
| Tunnel-Limit | 10.485.760 B |
| Reserve | 2.349.888 B |
| Unter dem Limit | ja |

Der SHA-256 des großen PDFs ist laufabhängig, weil `pdfunite` Zeitstempel in die erzeugte Datei schreibt. Für den Host-Test zählt der jeweils vor dem Aufruf gemessene Hash. Die Größe bleibt innerhalb des dokumentierten Tunnel-Limits; die tatsächliche Host-Grenze ist damit noch nicht beobachtet.

## 3. Privater Testtunnel

### 3.1 Vorbereitung

I1.1 nutzt den vorhandenen Fixture-Dienst. Der Dienst hat keinen KitaPlus-Zugang und keinen Produktionsspeicher.

```sh
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 600 .local/mcp-token
export KITAPLUS_MCP_TOKEN_FILE="$PWD/.local/mcp-token"
node packages/mcp/dist/cli.js fixture serve
```

In einem zweiten Terminal:

```sh
curl -fsS http://127.0.0.1:3000/healthz
```

Der Dienst bindet standardmäßig nur an `127.0.0.1`. Es wird kein Port veröffentlicht.

### 3.2 Tunnel und Laufzeitschlüssel

I1.2 und I1.3 brauchen einen eigenen Testtunnel der Ziel-Organisation und des Ziel-Workspace. Ein eigener Runtime-Key erhält Tunnels **Read + Use**; das Anlegen oder Bearbeiten braucht **Read + Manage**. Die Werte werden nur im Operator-Shell gesetzt und nicht in das Repository geschrieben.

```sh
read -rsp 'Runtime key: ' CONTROL_PLANE_API_KEY; echo
export CONTROL_PLANE_API_KEY
export CONTROL_PLANE_TUNNEL_ID='tunnel_...'
export KITAPLUS_MCP_AUTHORIZATION="Bearer $(cat .local/mcp-token)"
```

Die generische Profilvorlage liegt in [`examples/tunnel-client.fixture.yaml`](../../examples/tunnel-client.fixture.yaml). Sie liest Tunnel-ID und Runtime-Key aus der Umgebung und setzt den internen Bearer-Token über `env:KITAPLUS_MCP_AUTHORIZATION`. Der Tunnel erreicht den Dienst intern unter `http://127.0.0.1:3000/mcp`; für einen Sidecar im Compose-Netz lautet die URL `http://kitaplus-mcp:3000/mcp`.

```sh
tunnel-client doctor --config examples/tunnel-client.fixture.yaml --explain
tunnel-client run --config examples/tunnel-client.fixture.yaml
```

In einem dritten Terminal:

```sh
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS 'http://127.0.0.1:8080/health?details=true'
```

Der Tunnel-Client läuft nur auf Loopback; die Admin-Oberfläche unter `http://127.0.0.1:8080/ui` bleibt lokal. `tunnel-client run` muss während der Plugin-Erkennung und während jedes Tool-Aufrufs laufen.

Für einen Compose-Dienst gilt die vorhandene [`compose.yaml`](../../compose.yaml): standardmäßig ohne veröffentlichten Host-Port. Ein Host-Tunnel-Client erreicht den Container nur über einen temporären Loopback-Port (`127.0.0.1::3000`) oder als eigenen Sidecar im Compose-Netz. `0.0.0.0` oder eine öffentliche Portfreigabe sind für diesen Test nicht vorgesehen.

### 3.3 ChatGPT-Plugin

I1.4: In [ChatGPT Plugins](https://chatgpt.com/plugins) **Add custom MCP server** wählen, unter **Connection** den **Tunnel** und den vorgesehenen Tunnel auswählen, Authentifizierung gemäß Setup konfigurieren, Risikohinweis bestätigen und **Create as a plugin** wählen. Das Plugin im Ziel-Workspace installieren. Die Einrichtung erfolgt im Web; die Nutzung wird anschließend in Web und mobil geprüft.

## 4. Prüfmatrix

Jede Zeile wird in einem **frischen Chat** und ohne Prüfwerte im Prompt ausgeführt. Web und mobil sowie PDF und DOCX werden getrennt erfasst.

| Oberfläche | Format | Tool-Aufruf sichtbar | Vorschau | Download | Modellantwort | Weiterer Turn | Ergebnis |
|---|---|---|---|---|---|---|---|
| Web | PDF | offen | offen | offen | offen | offen | offen |
| Web | DOCX | offen | offen | offen | offen | offen | offen |
| iOS | PDF | offen | offen | offen | offen | offen | offen |
| iOS | DOCX | offen | offen | offen | offen | offen | offen |
| Android | PDF | offen | offen | offen | offen | offen | offen |
| Android | DOCX | offen | offen | offen | offen | offen | offen |

Pro Zeile festhalten: sichtbarer Tool-Aufruf, Vorschau, Download, tatsächliche Modellantwort, ob ein weiterer Nutzer- oder Gesprächsschritt nötig war, gemessener Hash und die Größe der gesamten MCP-Antwort.

### Prompts ohne Prüfwerte

PDF:

> Nutze das Plugin „KitaPlus Fixture“ und rufe `kita_test_get_original` mit `format: pdf` auf. Nenne mir die Abholcodes aus der Tabelle, die Werkstatt-Nummer von der Seite ohne Textschicht und den Abschlussvermerk der letzten Seite. Antworte nur mit Angaben aus der Datei.

DOCX:

> Nutze das Plugin „KitaPlus Fixture“ und rufe `kita_test_get_original` mit `format: docx` auf. Nenne mir die Abholcodes aus der Tabelle und den Abschlussvermerk im letzten Abschnitt. Antworte nur mit Angaben aus der Datei.

Falls das Modell das Plugin nicht auswählt, im selben Chat explizit `@KitaPlus Fixture` nennen und den zusätzlichen Turn protokollieren. Die Datei nicht in diesem Chat manuell anhängen; der manuelle Upload gehört nur in den getrennten Kontrollchat.

### Erwartete Werte zur Auswertung

Diese Werte dürfen nicht in den Prompt. Sie dienen nur dem Abgleich der Antwort.

| Datei | Tabelle | Reine Bildseite | Abschlussvermerk |
|---|---|---|---|
| PDF | Werkraum `KIWI-38`, Turnhalle `AHORN-62`; Vorgang `LINDENKARTE-472` | Werkstatt-Nummer `SANDUHR-905` | `ABENDSEGEL-748` |
| DOCX | Bauecke `WALNUSS-263`, Garten `ZITRONE-614`; Vorgang `WIESENBRIEF-481` | – | `NEBELLICHT-327` |

## 5. Fehlschlag und Kontrolle

1. **Direkter Ressourcenblock scheitert.** Wenn keine Antwort aus dem Dateiinhalt kommt, obwohl das Tool aufgerufen wurde, zuerst dieselbe Datei in einem **neuen Chat manuell** hochladen und denselben Prompt stellen. Ist die manuelle Antwort richtig, liegen die Bytes und das Modellformat vor; die Lücke betrifft dann den direkten Ressourcenblock oder den Host-Dateipfad. Preview oder Download allein ersetzen die Modellantwort nicht.
2. **App-Brücke nur bei belegtem Fehlschlag.** Erst wenn der direkte Pfad auf beiden Zieloberflächen reproduzierbar scheitert, eine minimale MCP-App ergänzen: Tool mit `_meta.ui.resourceUri`, UI-Ressource und ein `ui/update-model-context`-Aufruf mit derselben eingebetteten Ressource (`type: "resource"`, gleiche Bytes, MIME-Typ und Name). Die Host-Fähigkeit `hostCapabilities.updateModelContext.resource` prüfen. Danach in einem **folgenden Turn** nach den Dateiwerten fragen und festhalten, ob ein Nutzer- oder Gesprächsschritt nötig war.
3. **Originalbytes erhalten.** Für beide Wege vor und nach dem Test denselben Quellhash verwenden. Die App-Brücke darf die Bytes nicht neu kodieren, kürzen oder durch eine Vorschau ersetzen.
4. **Nicht als Ersatz zählen.** `window.openai.uploadFile`, `selectFiles`, `getFileDownloadUrl`, `openai/fileParams`, File-Entrypoints und File-Resources sind andere Kanäle. File-Entrypoints und File-Resources sind auf Web und mobil nicht verfügbar; sie belegen den direkten Modellkontext nicht.

## 6. Größeres Original im Host-Test

Wenn der direkte Pfad erfolgreich ist, dasselbe große PDF aus Abschnitt 2 über den bestätigten Weg prüfen. Dafür eine temporäre Kopie des Fixture-Pakets verwenden und die getrackte Datei nicht überschreiben:

```sh
npm run verify:originals:large
```

Für den Host-Test den temporären Dienst auf einem separaten Loopback-Port starten und die `url` im Tunnelprofil auf diesen Port zeigen lassen. Die Fragen aus Abschnitt 4 erneut stellen. Die Größe der gesamten MCP-Antwort aus dem lokalen Lauf (rund 8,14 MB) mit der beobachteten Host-Antwort vergleichen. Bei einem Fehler Format, Host, Tunnel und Größe getrennt festhalten; eine stille Kürzung ist kein Erfolg. Die tatsächliche Host-Grenze bleibt offen, bis sie beobachtet wurde.

## 7. Bereinigte Befunde

| Prüfung | Befund |
|---|---|
| Lokaler stdio-Transport | bestanden, bytegenau |
| Lokaler Streamable-HTTP-Transport | bestanden, bytegenau |
| Antwortkanal | `content[0].resource.blob` |
| Prüfwerte außerhalb der Dateien | nicht vorhanden |
| Standardantworten unter 10 MiB | ja |
| Großes PDF lokal unter 10 MiB | ja, rund 8,14 MB |
| ChatGPT Web, PDF/DOCX | **offen, nicht beobachtet** |
| ChatGPT mobil (iOS/Android), PDF/DOCX | **offen, nicht beobachtet** |
| Vorschau/Download/Modellantwort | **offen, nicht beobachtet** |
| App-Brücke | nicht ausgelöst, weil kein direkter Fehlschlag beobachtet wurde |

## 8. Manueller Schritt und Blocker

In der Ausführungsumgebung waren weder `tunnel-client` noch eine zugeordnete `CONTROL_PLANE_TUNNEL_ID`, ein Runtime-Key oder ein autorisierter ChatGPT-Test-Workspace vorhanden. Deshalb konnten I1.2 bis I1.4 und die Host-Matrix nicht ausgeführt werden. Der eine gesammelte manuelle Schritt ist:

1. Testtunnel in der Ziel-Organisation anlegen oder zuordnen und dem ChatGPT-Workspace zuweisen.
2. Runtime-Key mit Tunnels **Read + Use** im Operator-Shell bereitstellen; `tunnel-client` installieren.
3. Fixture-Dienst lokal starten, `tunnel-client doctor` und `run` mit der Profilvorlage ausführen.
4. Plugin in ChatGPT Web installieren und die Matrix aus Abschnitt 4 in frischen Web- und Mobil-Chats ausführen.
5. Nur bei reproduzierbarem Fehlschlag des direkten Pfads die App-Brücke prüfen und das große Original über den bestätigten Weg testen.

Ohne diesen Zugang bleibt der Host-Nachweis offen. Lokale Vorbereitung, Bytegleichheit und Envelope-Grenze sind abgeschlossen.

## 9. Abschalten und Hygiene

- `tunnel-client run` beenden, Plugin-Verbindung trennen, Testplugin entfernen.
- Testtunnel und Runtime-Key nach dem Test widerrufen, sofern sie nicht weiter benötigt werden.
- `.local/mcp-token` und temporäre Profile löschen. `.local/` ist bereits per `.gitignore` ausgeschlossen.
- Keine Tokens, Tunnel-IDs, Chat-URLs oder echten Kontodaten in Repository, Tickets oder Screenshots übernehmen.
- Den angeforderten Chat-Inhalt und lokal gespeicherte Installationsdaten nach den geltenden Einstellungen behandeln.
