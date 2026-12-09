# MCP-Betrieb, Transporte und Abnahme

Aktuelle Betriebsbeschreibung des Dienstes; der Werkzeugvertrag steht im [Tool-Vertrag](tool-schnittstelle.md), Container und Veröffentlichung in [Docker-Betrieb](docker-betrieb.md). Stand des lokal prüfbaren Verhaltens: Dezember 2026; die offene Live-Abnahme in ChatGPT ist unten ausdrücklich ausgewiesen.

## Transporte

- **Streamable HTTP** ist der Haupttransport: ein dauerhaft laufender Prozess bedient `POST /mcp` (MCP-Revision `2026-07-28`, ohne protokolleigene Sessions und GET-Stream). Die KitaPlus-Sitzung bleibt vom MCP-Transport getrennt. [MCP-Spezifikation](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- **stdio** ist derselbe Katalog über einen Kindprozess des Hosts – bequem für lokale Clients wie Codex oder den Inspector, ohne eigenen Port. Beide Transporte nutzen dieselbe Dienstschicht (`createProductionServices`), damit CLI, HTTP und stdio für gleiche Daten übereinstimmen.
- Verwendet wird die stabile Linie des offiziellen TypeScript-SDK (`@modelcontextprotocol/server`, Adapter `@modelcontextprotocol/node`); das Paket `@modelcontextprotocol/sdk` gehört zur älteren v1-Linie. Der versionsgeprüfte Stand steht in den Paketmanifesten und im [Implementierungsplan](implementierung/README.md#abhängigkeiten-und-basis-image).

## HTTP-Schutz im Detail

Der produktive Endpunkt (`serveProduction` in `packages/mcp/src/production-runtime.ts`) härtet den Fixture-Pfad für den Betrieb:

| Schutz | Verhalten |
|---|---|
| Bearer-Token | Pflicht auf jedem `/mcp`-Aufruf, auch auf Loopback; Quelle `KITAPLUS_MCP_TOKEN_FILE` oder `mcp-token` im Zustandsordner (beim ersten Start erzeugt, 0600); Vergleich per `timingSafeEqual`, bei Fehlschlag `401` mit `WWW-Authenticate: Bearer`. |
| Host-Prüfung | Erlaubt: `localhost`, `127.0.0.1`, `[::1]` plus die kommagetrennten Werte von `KITAPLUS_MCP_HOSTS` (im Compose-Netz z. B. `kitaplus-mcp`). |
| Origin-Prüfung | Browser-Origins werden pauschal abgelehnt; der Dienst ist Server-zu-Server. |
| Methode und Pfad | Nur `POST /mcp`; andere Methoden `405`, andere Pfade `404`. |
| Anforderungsgröße | JSON-RPC-Request-Body maximal 64 KiB (`MAX_MCP_REQUEST_BYTES`); Anfragen tragen nur Filter, Cursor und Referenzen. |
| Gesundheit | `GET /healthz` und `GET /readyz` antworten ohne Token und ohne Kontodaten (`{"status":"ok","mode":"production"}`). |
| Diagnose | Rotagiert: kein Request-Inhalt, keine Kontodaten, keine Secrets im Log. |

Bindung und Port: `KITAPLUS_BIND_HOST` (Standard `127.0.0.1`) und `KITAPLUS_PORT` (Standard `3000`). Der Zustandsordner ist plattformüblich (`~/Library/Application Support/kitaplus-mcp` bzw. `$XDG_STATE_HOME/kitaplus-mcp`) oder über `KITAPLUS_STATE_DIR`/`--state-dir` gesetzt; seine Inhalte (Sitzung, Installationsschlüssel, Token, bei Schreib-Opt-in das Auftragsbuch) sind owner-only.

## Client-Einbindung (generische Beispiele)

Lokaler HTTP-Client:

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

stdio-Client: `command: "node"`, Argumente `packages/mcp/dist/cli.js serve stdio` (bzw. im Container denselben Pfad unter `/app/...`). Ein statischer Bearer-Header passt zu einem privaten Einzeldienst; für öffentlich erreichbare Instanzen gilt die Alternative unten.

## Betriebsvarianten für ChatGPT

| Variante | Verbindung | Empfehlung |
|---|---|---|
| Lokaler Client (Codex, Inspector) | Streamable HTTP an `127.0.0.1:3000/mcp` oder stdio | Erste lokale Inbetriebnahme mit Fixture- oder echtem Dienst |
| Privates ChatGPT-Plugin | Selbstbetriebener Dienst ohne öffentlichen Port; `tunnel-client` baut ausgehend HTTPS zu OpenAI; in ChatGPT Web als benutzerdefinierter MCP-Server registriert | Bevorzugt für private Nutzung: kein eingehender Port, eigener Tunnel-Schlüssel, Zugriff auf den Dienst nur im Zielkonto |
| Öffentliche HTTPS-URL mit Auth | TLS-Reverse-Proxy auf `/mcp`, MCP-kompatible OAuth-2.1-Anmeldung mit serverseitiger Prüfung von Token, Zielgruppe, Scope und Elternprofil-Zuordnung | Nur bei Bedarf anderer Clients; ein beliebiger statischer Header-Key ist kein portabler Ersatz für Nutzer-OAuth |

Der optionale Tunnel-Client liegt als generische Beispielkonfiguration in [`examples/tunnel-client.fixture.yaml`](../examples/tunnel-client.fixture.yaml) (Platzhalter, keine echten IDs). Der Tunnel schützt den Netzpfad (dokumentiert: 10 MiB pro serialisierter Nachricht inklusive Hülle, 120 Sekunden bis zur Antwort); die Zuordnung zum Elternprofil hängt von der zugelassenen Plugin-Identität ab. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [ChatGPT-Plugin verbinden](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [ChatGPT-Authentifizierung](https://developers.openai.com/plugins/build/auth)

Für Deep Research und Company Knowledge dokumentiert OpenAI einen eigenen Kompatibilitätsvertrag (`search`/`fetch`); dieser Dienst zielt auf normale Chats. [MCP-Server für ChatGPT erstellen](https://developers.openai.com/api/docs/mcp)

## Abnahme: Fixture und Live sind getrennt

Zwei Nachweise werden konsequent nicht verwechselt:

1. **Fixture-Verifikation (lokal, ohne Konto, bestätigt).** Der Fixture-Dienst (`fixture serve|stdio`) liefert nur synthetische PDF- und DOCX-Dateien aus `packages/mcp/fixtures` über `kita_test_get_original`. `npm run verify:originals` prüft beide Dateien bytegenau über stdio und Streamable HTTP mit dem offiziellen MCP-Client (SHA-256-Vergleich, genau eine Binärressource, vollständige Antwortgröße); `npm run verify:originals:large` ergänzt ein ~5,8-MiB-PDF. Die Messwerte und der Prüfpfad stehen im [P1/I1-Prüfprotokoll](implementierung/07-p1-i1-pruefprotokoll.md) und [Integrationsreview](implementierung/08-integrationsreview.md). `bash scripts/smoke-container.sh` prüft zusätzlich das gebaute Image (Non-Root, `linux/amd64`, HTTP-Schutz) mit dem Fixture-Endpunkt.
2. **Live-Abnahme (echtes Konto, ChatGPT Web und mobil – offen).** Ob ChatGPT die Originaldateien im laufenden Chat tatsächlich vollständig nutzt, ist **nicht** nachgewiesen und wird auch in dieser Dokumentation nicht als erfolgt behauptet. Voraussetzung ist ein autorisierter Testtunnel und ein privates Plugin; der geplante Ablauf und die Bewertungskriterien stehen im [P1/I1-Prüfprotokoll](implementierung/07-p1-i1-pruefprotokoll.md) und in den [Abnahmekriterien der Roadmap](roadmap.md#abnahmekriterien). Ein sichtbarer Anhang, eine Vorschau oder ein Download belegt dabei noch nicht die Verwendung der Datei durch das Modell.

Für die Live-Prüfung gilt: synthetische Dateien verwenden, keine Familieninhalte in Tests einbringen, und Befunde als Befund protokollieren – keine Ergebnisse nicht erfinden.

## Vollständige Anhänge in ChatGPT

Der Aufruf für einen bestimmten Anhang liefert die unveränderte Datei als Eingabe für den Assistenten im laufenden Chat. Die bytegetreue Übergabe zum Host und die Verwendung im Modell werden getrennt geprüft; das Projekt übernimmt keine eigene Vorverarbeitung.

| Reihenfolge | Übergabe | Was der Test zeigen muss |
|---|---|---|
| 1. MCP-Tool-Ergebnis | `content` enthält eine eingebettete Ressource mit den Originalbytes als `blob`, MIME-Typ und Ressourcenreferenz. | Web und mobil nutzen eine Angabe, die ausschließlich in der Datei steht; die bytes stimmen mit der Quelldatei überein. |
| 2. MCP-App-Kontext | Falls der direkte Pfad nachweislich scheitert, übergibt eine kleine App dieselbe Ressource über `ui/update-model-context`. | Der Blocktyp wird vom Host unterstützt und der Assistent kann die Inhalte im folgenden Turn verwenden. |
| Danach anhand des Befunds entscheiden | Format-, Größen- oder Hostgrenzen protokollieren. | Eine reproduzierbare Grenze führt zu einer gezielten Anpassung, nicht zu Vorverarbeitung „auf Verdacht“. |

[MCP-Ressourcenformate](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) · [Modellsichtbare Tool-Ausgaben](https://developers.openai.com/plugins/reference#tool-results) · [OpenAI-MCP-Erweiterung](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#uiupdate-model-context-extensions)

## Opt-in-Schreib-Tools im Betrieb

`KITAPLUS_ABSENCE_TOOLS`, `KITAPLUS_MEAL_BOOKING_TOOLS` und `KITAPLUS_MEAL_CANCELLATION_TOOLS` aktivieren mit `1`, `true` oder `on` den jeweiligen Ablauf. `/mcp` und stdio verwenden `kitaplus-mcp approve` im selben Zustandsordner. Ohne Schreiboptionen bleiben sechs Lesewerkzeuge und das Auftragsbuch wird nicht geöffnet. [Tool-Vertrag](tool-schnittstelle.md#optionale-schreibwerkzeuge) · [Freigabegrenze](freigabe-f2.md)

## Native Chat-Freigabe

`serve http` stellt bei gesetztem `KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE` zusätzlich `/mcp/confirmation` bereit. Der Pfad nutzt Streamable HTTP mit MCP `2026-07-28`. Die aktivierten Schreibfunktionen erscheinen dort als `kita_report_absence`, `kita_book_meal`, `kita_book_meals` und `kita_cancel_meal` und zeigen die geprüfte Wirkung auf einer MCP-Apps-Karte. Verwende am privaten Zugang eine separat erzeugte zufällige Zeichenfolge aus mindestens 43 Base64url-Zeichen, etwa `openssl rand -hex 32`. Der normale Token für `/mcp` und der Host-Token sind getrennt.

Für einen Secure MCP Tunnel zeigt die Upstream-URL beispielsweise auf `http://kitaplus-mcp:3000/mcp/confirmation`. Der vertrauenswürdige Tunnelclient setzt `Authorization` serverseitig über `mcp.extra_headers` mit einem `env:`-Verweis auf seinen privaten Wert `Bearer <Host-Token>`. Der Wert gehört ausschließlich in die Laufzeitkonfiguration dieses Gateway-Pfads. Stelle den Bestätigungspfad nur dem autorisierten Host zur Verfügung und begrenze den Tunnelzugang auf den eigenen Arbeitsbereich. Der Host isoliert die Kartenmetadaten vom Modell. Die Karte erhält einen zufälligen, fünf Minuten gültigen Schlüssel, der genau einmal für den vorbereiteten Auftrag verwendbar ist. Nach einem Neustart braucht ein offener Auftrag eine neue Karte. [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

### Fiktive Chat-Freigabeprobe

Auf dem bereits konfigurierten Chat-Zugang steht vorübergehend `kita_test_chat_confirmation` zur Verfügung. Die Probe benötigt nur die Auswahl `surface` mit `web` oder `mobile` und zeigt eine feste Vorschau mit fiktiven Daten. Bei gemeldeter Standard- und OpenAI-Formularfähigkeit verwendet sie das [OpenAI-Formularformat](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#openai-form-elicitation). Die anderen Werkzeuge verwenden weiterhin ihre bisherigen Abläufe.

Für die Auswertung lassen sich die Container-Logs nach `kitaplus-confirmation-probe` filtern. Die Ereignisse zeigen je Testlauf die gemeldeten Formularfähigkeiten, das gewählte Format und die klassifizierte Entscheidung. Bei einem geschlossenen Dialog kann die Rückmeldung ganz ausbleiben. Die Probe nutzt ausschließlich kurzlebigen Speicher im Prozess und greift weder auf das KitaPlus-Konto noch auf das Freigabejournal zu.

Mit `kita_test_confirmation_card` lassen sich dieselben fiktiven Daten als [MCP-Apps-Karte](https://developers.openai.com/plugins/build/chatgpt-ui#inline-card) anzeigen. Die Schaltflächen geben die Testentscheidung über ein ausschließlich für die Karte vorgesehenes Tool zurück. Der Server akzeptiert für jede Karte einen Rückruf und verwirft den kurzlebigen Schlüssel danach. Für die Auswertung stehen `card-ready`, `resource-read` und `decision` unter `kitaplus-confirmation-card-probe` in den Container-Logs. Der Abruf der Karte allein belegt ihre Darstellung im Chat noch nicht.
