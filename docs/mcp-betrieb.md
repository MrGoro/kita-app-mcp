# MCP-Transporte und ChatGPT

Stand 6. Dezember 2026.

## Standard und SDK

- **Streamable HTTP** ist der Haupttransport. Ein dauerhaft laufender Prozess bedient einen Endpunkt wie `/mcp`. Die KitaPlus-Sitzung bleibt vom MCP-Transport getrennt. Die MCP-Revision `2026-07-28` arbeitet ohne protokolleigene Sessions und separaten GET-Stream. Das offizielle TypeScript SDK v2 kann über `createMcpHandler` auch ältere 2025er-Clients bedienen. [MCP-Spezifikation](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [TypeScript SDK über HTTP](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/http.md)
- **stdio** ist weiterhin ein Standardtransport und wird von Codex unterstützt. Der Host startet den Server als Kindprozess. Für einen schnellen lokalen Versuch ist das bequem. Derselbe Tool-Katalog kann mit dem offiziellen SDK beide Transporte nutzen. Sinnvoll als optionaler Modus, wenn Registrierung, Sitzungsspeicher und Tests gemeinsam bleiben. Die Cloud-Abnahme hängt an Streamable HTTP. [MCP-Transporte](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) · [Codex MCP-Dokumentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- Vorgesehen ist die aktuelle stabile Linie des offiziellen TypeScript SDK. Das Projekt veröffentlicht v2 über `@modelcontextprotocol/server` und optionale Adapter wie `@modelcontextprotocol/node`. Das Paket `@modelcontextprotocol/sdk` gehört zur gepflegten v1-Linie. Der Versionssatz wird beim ersten Implementierungsschritt frisch geprüft und mit Inspector, Codex und ChatGPT getestet. [Abhängigkeiten und Basis-Image](implementierung/README.md#abhängigkeiten-und-basis-image) · [Offizielles TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## Betriebsvarianten

| Variante | Verbindung | Empfehlung |
|---|---|---|
| Codex auf dem Mac | Lokaler Dienst per Streamable HTTP an `127.0.0.1`, expliziter Port und `/mcp`. Alternativ startet Codex den Prozess via stdio. | Lokal denselben HTTP-Pfad wie später nutzen. Host- und Origin-Prüfung sowie einen lokalen Zugriffsschutz vorsehen, wenn echte Postfachdaten bereitstehen. |
| Privates ChatGPT-Plugin | Der Dienst läuft auf einem selbst betriebenen Server. Ein `tunnel-client` erreicht ihn intern per HTTP und baut ausgehend HTTPS zu OpenAI auf. In ChatGPT Web wird der Tunnel als benutzerdefinierter MCP-Server hinzugefügt und als privates Plugin installiert. | Bevorzugt. Der KitaPlus-Dienst braucht keinen öffentlichen Port. Ein separater Tunnel und eigenes Service-Secret begrenzen den Zugriff auf diesen Dienst. |
| Öffentliche HTTPS-URL mit Auth | TLS-Reverse-Proxy auf `/mcp`, MCP-kompatible OAuth-2.1-Anmeldung für Nutzer. Serverseitig Zugriffstoken, Zielgruppe, Scope und Zuordnung zum Elternprofil prüfen. | Alternative bei fehlender Tunnel-Verfügbarkeit oder Bedarf an anderen Clients. ChatGPT unterstützt für benutzerspezifische Daten OAuth, einschließlich dokumentierter Discovery und PKCE. Ein beliebiger statischer API-Key, den ChatGPT als eigenen Header senden soll, ist kein portabler Ersatz. |

[ChatGPT-Plugin verbinden](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [ChatGPT-Authentifizierung](https://developers.openai.com/plugins/build/auth) · [MCP-Autorisierung](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

## Private Container-Verbindung

Der MCP-Dienst und der optionale `tunnel-client` laufen in einem eigenen Compose-Netz ohne veröffentlichte Ports. Der Tunnel nutzt einen internen MCP-Endpunkt und einen eigenen Laufzeitschlüssel. Der MCP-Dienst erhält nur die für KitaPlus und seine Zugriffskontrolle vorgesehenen Secrets. Host-Port, Reverse-Proxy und Ziel-Workspace sind lokale Betreiberkonfiguration.

Der Tunnel schützt den Netzpfad. Die Zuordnung zum Elternprofil hängt von der zugelassenen Plugin-Identität ab. Für einen privaten Einzelnutzer kommt interne Dienstauthentifizierung infrage, wenn der Zugriff im Zielkonto nachweislich auf diesen Nutzer beschränkt ist. Bei öffentlichem HTTPS oder geteiltem Zugriff ist Nutzer-OAuth mit serverseitiger Zuordnung zum Elternprofil vorgesehen. [Custom-MCP-Verbindungsoptionen](https://developers.openai.com/api/docs/guides/custom-mcp-server) · [Tunnel und OAuth-Discovery](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#oauth)

## Abnahme auf den Zieloberflächen

OpenAI dokumentiert mobile Nutzung für Plugins, die dem jeweiligen Konto zur Verfügung stehen. Einrichtung und Installation des benutzerdefinierten Servers erfolgen laut Anleitung im Web. Zur Abnahme in einem neuen mobilen Chat einen persönlichen Postfachtext und einen vollständigen Anhang über das Plugin abrufen. Konto- und Workspace-Regeln sowie tatsächliche Verfügbarkeit des privaten Plugins bleiben bis dahin offen. [ChatGPT Plugin-Nutzung](https://learn.chatgpt.com/docs/plugins) · [Custom MCP in ChatGPT](https://developers.openai.com/api/docs/guides/custom-mcp-server)

## Opt-in-Abwesenheitstools

`KITAPLUS_ABSENCE_TOOLS=1` (auch `true` oder `on`) registriert bei `serve http` und `serve stdio` zusätzlich `kita_prepare_absence` und `kita_submit_absence`; ohne die Variable bleibt der Katalog die sechs Lese-Tools und der Freigabespeicher wird nicht geöffnet. Die Flag allein gewährt keinen Schreibzugriff: `kita_submit_absence` sendet nur eine vorher vorbereitete Meldung, die der private Betreiber mit `kitaplus-mcp approve` im selben Zustandsordner persönlich freigegeben hat, und sendet genau einmal. Der Vertrag der beiden Tools steht im [Tool-Vertrag](tool-schnittstelle.md).

## Opt-in-Mahlzeiten-Tools

`KITAPLUS_MEAL_BOOKING_TOOLS=1` (auch `true` oder `on`) ist ein unabhängiges Opt-in: es registriert zusätzlich `kita_prepare_meal_booking` und `kita_submit_meal_booking` und öffnet den Freigabespeicher auch ohne das Abwesenheit-Flag. Sind beide Flags gesetzt, teilen beide Abläufe das eine Register desselben Zustandsordners. Wie beim Abwesenheit-Opt-in gewährt die Flag allein keinen Schreibzugriff: `kita_submit_meal_booking` sendet nur eine vorher vorbereitete Bestellung, die der private Betreiber mit `kitaplus-mcp approve` im selben Zustandsordner persönlich freigegeben hat, und sendet genau einmal. Der Vertrag der beiden Tools steht im [Tool-Vertrag](tool-schnittstelle.md).

Der geplante Umfang gilt für normale Chats. Für Deep Research und Company Knowledge dokumentiert OpenAI einen eigenen Kompatibilitätsvertrag mit den Tools `search` und `fetch`. [MCP-Server für ChatGPT erstellen](https://developers.openai.com/api/docs/mcp)

## Vollständige Anhänge in ChatGPT

Der Aufruf für einen bestimmten Anhang liefert die unveränderte Datei als Eingabe für den Assistenten im laufenden Chat. Die bytegetreue Übergabe zum Host und die Verwendung im Modell werden getrennt geprüft. Das Projekt übernimmt keine eigene Vorverarbeitung für die erste Probe. Wie ChatGPT die Originaldatei intern für das gewählte Modell aufbereitet, ist Teil des Host-Verhaltens.

| Reihenfolge | Übergabe | Was der Test zeigen muss |
|---|---|---|
| 1. MCP-Tool-Ergebnis | `content` enthält eine eingebettete Ressource mit den Originalbytes als `blob`, MIME-Typ und Ressourcenreferenz. | ChatGPT Web und mobil nutzen eine Angabe, die ausschließlich in der Datei steht. Die am Host verifizierbaren Bytes stimmen mit der Quelldatei überein. |
| 2. MCP-App-Kontext | Falls der direkte Pfad scheitert, übergibt eine kleine App dieselbe eingebettete Ressource über `ui/update-model-context` in den Gesprächskontext. | ChatGPT unterstützt den Blocktyp zur Laufzeit, und der Assistent kann die Inhalte im folgenden Turn verwenden. OpenAI dokumentiert eingebettete Ressourcen für diese Brücke. Das konkrete Verhalten für PDF und Word bleibt zu testen. |
| Danach anhand des Befunds entscheiden | Format-, Größen- oder Hostgrenzen protokollieren und eine gezielte Anpassung für die betroffene Datei prüfen. | Eine Vorschau, ein Download oder eine separate API-Inferenz messen etwas anderes als die Verwendung der Datei im laufenden Chat. Sie erfüllen allein die Abnahme für diesen Chat nicht. |

Der Tunnel dokumentiert 10 MiB pro serialisierter Nachricht inklusive Hülle und 120 Sekunden bis zur Antwort. Die Base64-Kodierung der binären Ressource braucht zusätzlichen Platz. Der Abgleich erfolgt gegen die fertige Antwort und die tatsächlich gemessenen Host-Grenzen. Bei einer Größenüberschreitung wird der Anhang als solcher gemeldet. Die Datei wird nicht still gekürzt. [MCP-Ressourcenformate](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) · [Modellsichtbare ChatGPT-Tool-Ausgaben](https://developers.openai.com/plugins/reference#tool-results) · [OpenAI-Spezifikation zur MCP-App-Brücke](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#uiupdate-model-context-extensions) · [Tunnel-Grenzen](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
