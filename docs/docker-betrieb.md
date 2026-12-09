# Docker-Betrieb, Veröffentlichung und Recovery

Das Docker-Image enthält den TypeScript-API-Client und den MCP-Dienst aus demselben Quellstand und lässt sich lokal bauen. Es ist ein einziges versioniertes OCI-Image für `linux/amd64`. Konfiguration, Tool-Vertrag und Freigabegrenze: [Tool-Vertrag](tool-schnittstelle.md), [MCP-Betrieb](mcp-betrieb.md).

## Laufzeit und Konfiguration

| Bereich | Standard |
|---|---|
| Build | Multi-Stage-Build für `linux/amd64` auf Basis-Image `node:26.14.0-trixie-slim` (fester Digest im [Dockerfile](../Dockerfile)); Build-Stufe kompiliert beide Workspaces, Laufzeit-Image enthält nur kompilierte Pakete und Produktionsabhängigkeiten ([Versionsprüfung](implementierung/README.md#abhängigkeiten-und-basis-image)) |
| Prozess | Startet produktiv `serve http` als unprivilegierter Benutzer `node` (`init: true`, kontrollierte Beendigung per SIGTERM). Dasselbe CLI steht im Image für Diagnose und interaktive Anmeldung bereit; der Fixture-Dienst bleibt ein expliziter Befehl (`fixture serve`) |
| Netzwerk | Der [Compose-Stack](../compose.yaml) startet den Dienst auf Streamable HTTP unter `/mcp` im privaten Compose-Netz und veröffentlicht **keinen** Host-Port. Ein lokaler Test kann einen Loopback-Port gezielt in einer Override-Datei veröffentlichen; der Smoketest macht genau das temporär |
| Härtung | `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`; Bindung im Container über `KITAPLUS_BIND_HOST=0.0.0.0`, erlaubter Host-Wert `KITAPLUS_MCP_HOSTS=kitaplus-mcp` |
| Konfiguration | `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT`, `KITAPLUS_STATE_DIR` (im Image `/data`), `KITAPLUS_MCP_HOSTS`, `KITAPLUS_MCP_TOKEN_FILE`, `KITAPLUS_INSTALLATION_KEY_FILE`, optional `KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE`; Schreib-Opt-ins unter [Tool-Vertrag](tool-schnittstelle.md#optionale-schreibwerkzeuge) |
| Sitzung | Ein privates Volume unter `/data` enthält Sitzung, Installationsschlüssel und Sperrdaten; es gehört dem Image-Benutzer `node` (0700) und übersteht einen Containerwechsel |
| Secrets | Der Bearer-Token kommt aus einer Compose-Secret-Datei (`KITAPLUS_MCP_TOKEN_FILE`, Standard `.local/mcp-token`); Registry-Zugang, Tunnel-ID, Eltern-Zugang und Sitzungstoken werden außerhalb des Quellstands konfiguriert |
| Gesundheit | `GET /healthz` ist der Container-HEALTHCHECK; `/readyz` antwortet ohne Token und ohne Kontodaten |

## Starten und Prüfen

```sh
mkdir -p .local
chmod 700 .local
openssl rand -hex 32 > .local/mcp-token
chmod 644 .local/mcp-token   # Der Host-Ordner schützt die Datei; der Containerprozess kann sie lesen
docker compose up --build --wait
```

Anmeldung und Freigabe laufen interaktiv **im Container mit demselben Volume** – deshalb greifen Sitzungs-Sperre und Freigaberegister für alle Prozesse:

```sh
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js status
docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js approve --ref <action_ref>
```

Ohne TTY schlägt `login` und `approve` fehl (siehe [Freigabegrenze F2](freigabe-f2.md)). `docker compose down --volumes` entfernt Container, Netzwerk und Zustandsvolume.

Die Standard-Compose-Umgebung setzt nur Bindung, Host-Allowlist und Token-Datei. Schreib-Flags schaltet eine Compose-Override-Datei oder ein einzelner Lauf explizit zu – sie ändern nichts am Freigabezwang:

```sh
docker compose run --rm -e KITAPLUS_ABSENCE_TOOLS=1 kitaplus-mcp serve stdio
```

Für die native Chat-Freigabe mountet der Dienst zusätzlich die private Datei des Host-Tokens als Compose-Secret und setzt `KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE` auf ihren Containerpfad. Die Upstream-Konfiguration des vertrauenswürdigen Gateways verwendet denselben Host-Token und den Pfad `/mcp/confirmation`. [Konfiguration des Chat-Zugangs](mcp-betrieb.md#native-chat-freigabe)

### Image aus GHCR starten

```sh
KITAPLUS_IMAGE='ghcr.io/owner/repository@sha256:<digest>' docker compose up --no-build --pull always --wait
```

## Veröffentlichung (CI und GHCR)

Der [CI-Workflow](../.github/workflows/ci.yml) prüft jeden Push und Pull Request (`npm ci`, `npm run typecheck`, `npm test`), baut das `linux/amd64`-Image und führt den Container-Smoketest (`bash scripts/smoke-container.sh`) gegen das gebaute Image aus. Der Smoketest prüft dabei beide Oberflächen: den expliziten Fixture-Dienst (synthetische Endpunkte, bytegleiche Dateien) und den Produktions-Standard-Einstiegspunkt (`serve http` mit Bearer-Auth, genau den sechs Lese-Tools, Owner-only-Zustandsordner des Benutzers `node` und Zustandsdauer über einen Containerwechsel hinweg) – jeweils mit wegwerfbarem synthetischem Zustand. Auf `main` übernimmt der Publish-Job genau das geprüfte Artefakt:

- Tagging als `ghcr.io/<repo>:sha-<vollständiger Commit-SHA>`; bei einem Lauf auf `main` zusätzlich `:main` – ein Nachlauf älterer Commits verschiebt `main` nie zurück.
- Verifikation vor der Meldung: Digest-Abruf, Vergleich von OS/Architektur und Image-ID mit dem geprüften Build; die Digest-Referenz steht in der Zusammenfassung des Publish-Jobs und ist die Referenz für festes Deployment und Rückrollen.
- Bei einem privaten Paket meldet Docker zuvor mit einem GitHub-Zugang mit `read:packages` an. [GHCR-Anmeldung](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

Für einen öffentlichen Release sind passende Versionstags für die npm-Pakete und das OCI-Image vorgesehen; die Pakete sind derzeit privat (`private: true`) und werden zum Release-Zeitpunkt gesetzt.

### Prüfpflicht vor der Veröffentlichung

- Das Image baut und startet aus einem frischen Checkout für `linux/amd64`; Architektur, Prozessbenutzer, Healthcheck und Dienstbeendigung sind geprüft.
- Die Standard-Compose-Konfiguration veröffentlicht keinen Host-Port (der Smoketest prüft das maschinell); dokumentierter lokaler Zugriff bindet an Loopback.
- Ein Containerwechsel behält den Sitzungsstand im privaten Volume; ein fehlender oder abgelaufener Zustand erzeugt einen verständlichen Status und eine nachholbare interaktive Anmeldung.
- Tests mit künstlichen Daten liefern über npm/CLI und Container denselben MCP-Toolvertrag; ein synthetisches Original stimmt nach der Übergabe bytegenau überein.
- Dateibaum, npm-Tarballs und Image-Inhalt werden auf echte Sitzungsdaten, Zugangsdaten, Anhangsinhalte und private Infrastrukturbezüge geprüft – offen sind nur die in [MCP-Betrieb](mcp-betrieb.md#abnahme-fixture-und-live-sind-getrennt) ausgewiesenen Live-Abnahmen.

## Recovery

| Lage | Vorgehen |
|---|---|
| Sitzung abgelaufen oder abgewiesen | `docker compose exec kitaplus-mcp node /app/packages/mcp/dist/cli.js login` im Container mit demselben Volume; `status` meldet den Zustand ohne Zugangsdaten. Ein Neustart des Dienstes allein erneuert nichts. |
| Container ersetzt oder Dienst neu gestartet | Volume `kitaplus-state` bleibt erhalten; Installationsschlüssel, Referenzen und Auftragsbuch überleben den Wechsel. |
| Volume gelöscht (`down --volumes`) | Sitzung, Installationsschlüssel und Auftragsbuch sind weg: erneute Anmeldung nötig; zuvor prepared, aber nicht gesendete Aufträge sind verwirkt (nichts wurde gesendet, wenn nie `approve`+`submit` erfolgreich lief). Ein laufender `submit` ist vorher in der KitaPlus-Eltern-App zu verifizieren. |
| Auftrag `uncertain` | Der Auftrag blockiert weitere Versuche für dieselbe Wirkung – **kein Reset, kein Wiederholen** ([Freigabegrenze F2](freigabe-f2.md#abbruch-bleibt-blockiert-bis-der-ausgang-unabhängig-verifiziert-ist)). Den tatsächlichen Stand in der KitaPlus-Eltern-App prüfen und erst dann neu vorbereiten. |
| Bearer-Token kompromittiert | Neue Secret-Datei erzeugen (`openssl rand -hex 32`), Dienst neu starten; alte Token-Datei ungültig machen. Der Zustandsordner selbst bleibt gültig. |
| Zustandsordner/Berechtigung fehlerhaft | Der Dienst verlangt ein Owner-only-Verzeichnis (0700, kein Symlink) und bricht sonst mit einer statischen Meldung ab; Berechtigungen des Host-Verzeichnisses der Token-Datei prüfen. |

Öffentliche Dateien, Container-Layer und Release-Artefakte enthalten ausschließlich synthetische Beispiele, neutrale Servicenamen und Platzhalter; private Hostnamen, Verzeichnisse, Konten und Live-Logs werden außerhalb des Repositorys geführt.

## Geplanter Release auf GHCR und npm

Der Release ist geplant, aber noch nicht durchgeführt; die folgenden Punkte sind Planung, kein Ist-Zustand.

- Ein GitHub-Release mit einem SemVer-Tag wie `v0.1.0` veröffentlicht das AMD64-Image und beide npm-Pakete mit derselben Version. Der Release-Workflow muss den geprüften Commit dem Git-Tag eindeutig zuordnen.
- Auf GHCR verweist der Versionstag `v0.1.0` auf den bereits von CI geprüften Image-Digest dieses Commits. `latest` folgt dem jeweils jüngsten stabilen Release. Für laufende Entwicklungstests bleibt `main` der Tag für das von CI geprüfte Entwicklungsimage.
- Auf npm wird zuerst der API-Client veröffentlicht und anschließend der MCP-Server mit seiner Abhängigkeit von genau dieser Client-Version. Vor dem ersten Publish werden die endgültigen Paketnamen festgelegt und die beiden Workspaces zur Veröffentlichung freigegeben. Ein stabiler Release aktualisiert auch den npm-Dist-Tag `latest`.
- Die Startanleitung umfasst die interaktive Anmeldung und den anschließenden MCP-Start per stdio oder HTTP. Mit den aktuellen Paketnamen wäre der Einstieg zum Beispiel `npx kitaplus-mcp@0.1.0 login`, gefolgt von `npx kitaplus-mcp@0.1.0 serve stdio`.

Die Anleitung arbeitet mit einem leeren lokalen Checkout und dokumentiert Anmeldung, Volume, Portbindung, Update und erneute Anmeldung. Das Beispiel für einen privaten Tunnel ist ein optionaler Bestandteil.

[Offizielles Node.js-Image](https://hub.docker.com/_/node) · [Docker Build Best Practices](https://docs.docker.com/build/building/best-practices/) · [Compose-Secrets](https://docs.docker.com/compose/how-tos/use-secrets/)
