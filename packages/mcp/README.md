# kitaplus-mcp

MCP-Server für Termine, Mitteilungen, Originalanhänge und Verpflegungsdaten der KitaPlus-Eltern-App. Der Server startet im Lesemodus. Optionale Buchungen, Abbestellungen und Abwesenheitsmeldungen erfordern eine persönliche Freigabe. Voraussetzung ist Node.js 26 ab 26.14.0.

## Lokal anmelden und starten

```sh
npx --yes kitaplus-mcp@latest login
npx --yes kitaplus-mcp@latest status
```

Die Anmeldung fragt Zugangsdaten und gegebenenfalls den Einmalcode interaktiv im Terminal ab. `status` zeigt den Sitzungsstatus. Für eine reproduzierbare Installation lässt sich `@latest` in allen Befehlen durch dieselbe veröffentlichte Version ersetzen.

### stdio

Nach der Anmeldung kann ein lokaler MCP-Client den Server mit dieser Konfiguration starten. Das genaue Format hängt vom Client ab.

```json
{
  "mcpServers": {
    "kitaplus": {
      "command": "npx",
      "args": ["--yes", "kitaplus-mcp@latest", "serve", "stdio"]
    }
  }
}
```

### Streamable HTTP

```sh
npx --yes kitaplus-mcp@latest serve http
```

Der lokale Endpunkt ist `http://127.0.0.1:3000/mcp`. Der MCP-Client benötigt den Inhalt der Datei `mcp-token` aus dem Zustandsordner als Bearer-Token. Über `KITAPLUS_STATE_DIR` lässt sich für Anmeldung und Server derselbe Zustandsordner festlegen.

Dieses Projekt ist unabhängig vom Anbieter der KitaPlus-Eltern-App. [Quellcode und Dokumentation](https://github.com/MrGoro/kita-app-mcp)
