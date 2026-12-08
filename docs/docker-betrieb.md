# Docker-Betrieb und Veröffentlichung

Das Docker-Image gehört zur ersten Version. Es enthält den TypeScript-API-Client und den MCP-Dienst aus demselben Quellstand und lässt sich lokal bauen. Für den Start ist ein einziges versioniertes OCI-Image für `linux/amd64` vorgesehen.

## Laufzeit und Konfiguration

| Bereich | Geplanter Standard |
|---|---|
| Build | Multi-Stage-Build für `linux/amd64` mit aktuell überprüftem Node.js-LTS-Basis-Image und eingechecktem Lockfile. Im Laufzeit-Image liegen die kompilierten Pakete und deren Produktionsabhängigkeiten. [Versionsprüfung](implementierung/README.md#abhängigkeiten-und-basis-image) |
| Prozess | Startet den produktiven MCP-Dienst (`serve http`) als eigenen, unprivilegierten Benutzer. Beendet sich bei `SIGTERM` kontrolliert. Für Diagnose und interaktive Anmeldung steht das gleiche CLI-Kommando im Image bereit; der synthetische Fixture-Dienst bleibt als expliziter Befehl (`fixture serve`) verfügbar. |
| Netzwerk | Ein generisches Compose-Beispiel startet den Dienst auf Streamable HTTP unter `/mcp` im privaten Compose-Netz und veröffentlicht keinen Host-Port. Ein optionaler Tunnel-Client erreicht ihn über den Servicenamen. Der normale Compose-Bridgebetrieb erlaubt ausgehendes HTTPS zu KitaPlus und zum Tunnel-Anbieter. Ein lokaler Test kann den Port gezielt nur an Loopback des Hosts veröffentlichen. |
| Konfiguration | Vorgesehene Parameter sind `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT`, `KITAPLUS_STATE_DIR`, `KITAPLUS_MCP_HOSTS` und `KITAPLUS_MCP_TOKEN_FILE`. Der reguläre lokale Start bindet an Loopback, das Container-Profil bindet innerhalb des Containers. Jeder `/mcp`-Aufruf braucht den Bearer-Token auch auf Loopback; Browser-Origins werden pauschal abgelehnt, erlaubte `Host`-Werte kommen aus `KITAPLUS_MCP_HOSTS`. |
| Sitzung | Ein privates Volume unter `/data` enthält Sitzung, Installationsschlüssel und Sperrdaten; es gehört dem Image-Benutzer `node` und übersteht einen Containerwechsel. Dateirechte sind auf den Dienstbenutzer begrenzt. Reauth erfolgt über einen interaktiven CLI-Lauf mit demselben Volume und derselben Sitzungssperre. Passwort und Einmalcode werden zur Laufzeit eingegeben. |
| Secrets | Dienstschlüssel werden über Runtime-Dateien eingebunden. Der optionale Tunnel hat einen eigenen Laufzeitschlüssel und eigenen Dienst. Registry-Zugang, Tunnel-ID, Eltern-Zugang und Sitzungstoken werden außerhalb des Quellstandes konfiguriert. |
| Gesundheit und Logs | `/healthz` prüft den Prozess lokal. `/readyz` prüft Initialisierung und Zugriff auf den konfigurierten Zustand, ohne regelmäßig die KitaPlus-Anmeldung auszulösen. Der authentifizierte CLI-Status steht für Details zur Eltern-Sitzung zur Verfügung. Logs verwenden stdout/stderr mit technischen Betriebsdaten. |
| Anhänge | Der Dienst lädt nur ausgewählte Originale und hält sie für die Übergabe kurz im Speicher. Das Volume dient dem Sitzungszustand. Ein Neustart soll keinen Anhangscache erfordern. |

[Offizielles Node.js-Image](https://hub.docker.com/_/node) · [Docker Build Best Practices](https://docs.docker.com/build/building/best-practices/) · [Compose-Secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

## GitHub Actions und GHCR

Der [Workflow](../.github/workflows/ci.yml) baut das `linux/amd64`-Image auf GitHub Actions und führt den Container-Smoketest für Pull Requests und `main` aus. Ein separater Publish-Job übernimmt auf `main` genau das geprüfte Image aus dem CI-Artefakt und verwendet das interne `GITHUB_TOKEN` für GHCR. Er prüft den Abruf per Digest und vergleicht die Image-ID mit dem geprüften Build.

Der Registry-Pfad leitet sich aus dem jeweiligen GitHub-Repository ab. `main` führt zum aktuellen geprüften Entwicklungsstand. `sha-<vollständiger Commit-SHA>` ordnet das Image einem Quellstand zu. Für Betrieb und Rückrollen eignet sich die vollständige Digest-Referenz aus der Zusammenfassung des Publish-Jobs. [Start mit Compose](../README.md#image-aus-ghcr-starten)

## Release auf GHCR und npm

Der [Release-Workflow](../.github/workflows/release.yml) läuft bei einem veröffentlichten stabilen GitHub-Release des öffentlichen Repositorys. Er erwartet einen Tag wie `v0.1.0`, dieselbe Version in allen drei Paketmanifesten und einen erfolgreichen CI-Push-Lauf auf `main` für den getaggten Commit. Bei einem manuellen Start baut und prüft der Workflow ausschließlich die npm-Tarballs und stellt sie als Artefakt `tested-npm-packages` bereit. Dieser Start ist auch im privaten Repository möglich.

GHCR erhält den Versionstag für den bereits vorhandenen und erneut geprüften AMD64-Image-Digest des Release-Commits. Auf npm wird zuerst `kitaplus-client` und danach `kitaplus-mcp` veröffentlicht. Bei automatisierten Releases setzt der Workflow die `latest`-Tags erst nach der Prüfung beider npm-Versionen und nur für den auf GitHub als *Latest* markierten Release. Der npm-Dist-Tag `release` kennzeichnet die zuletzt vom Workflow eingestellte Paketversion, auch während der Veröffentlichung. Der GHCR-Tag `main` bleibt der Einstieg für Entwicklungs- und Live-Tests. [MCP-Start über npm](../packages/mcp/README.md)

### Erster öffentlicher Release

1. Nach der Abnahme Repository und das vorhandene GHCR-Paket öffentlich schalten. Den erfolgreichen CI-Push-Lauf auf `main` und den anonymen Zugriff auf `ghcr.io/mrgoro/kita-app-mcp:sha-<vollständiger Commit-SHA>` prüfen.
2. Den manuellen Release-Workflow am vorgesehenen Commit auf `main` starten und die geprüften Tarballs herunterladen. Die erstmalige Anlage auf npm mit dem eigenen Konto und 2FA durchführen. Zuerst `npm publish ./kitaplus-client-0.1.0.tgz --access public --ignore-scripts`, dann `npm publish ./kitaplus-mcp-0.1.0.tgz --access public --ignore-scripts` ausführen. Die Dateinamen an die Release-Version anpassen.
3. Den stabilen GitHub-Release für denselben Commit als *Latest* veröffentlichen. Der Workflow vergleicht bei bereits vorhandenen npm-Versionen die Tarball-Integrität und bei vorhandenen GHCR-Versionstags den Digest. Nach einem korrigierbaren Fehler kann derselbe Workflow erneut gestartet werden. Ein Integritäts- oder Digest-Konflikt erfordert die Prüfung der bereits veröffentlichten Version.
4. Kurz vor dem ersten automatisierten npm-Release für beide Pakete GitHub Actions als Trusted Publisher einrichten. Owner `MrGoro`, Repository `kita-app-mcp`, Workflow `release.yml`. Sowohl `npm publish` als auch die Verwaltung von Dist-Tags erlauben. Eine neue Trusted-Publisher-Konfiguration muss innerhalb von zwei Tagen durch eine erfolgreiche Veröffentlichung bestätigt werden. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

Die Anleitung arbeitet mit einem leeren lokalen Checkout und dokumentiert Anmeldung, Volume, Portbindung, Update und erneute Anmeldung. Das Beispiel für einen privaten Tunnel ist ein optionaler Bestandteil. Öffentliche Dateien, Container-Layer und Release-Artefakte enthalten ausschließlich synthetische Beispiele, neutrale Servicenamen und Platzhalter. Private Hostnamen, Verzeichnisse, Konten, Live-Logs und eigene Deployments werden außerhalb des Repositorys geführt.

## Abnahme vor dem Tag

- Das Image lässt sich aus einem frischen Checkout für `linux/amd64` bauen und starten. Architektur, Prozessbenutzer, Healthchecks und Dienstbeendigung sind geprüft.
- Die Standard-Compose-Konfiguration veröffentlicht keinen Host-Port. Der dokumentierte lokale Zugriff bindet an Loopback. Der private Tunnel ist separat schaltbar. Autorisierte und nicht autorisierte MCP-Aufrufe werden unterschieden.
- Ein Containerwechsel behält den Sitzungsstand im privaten Volume. Ein fehlender oder abgelaufener Zustand erzeugt einen verständlichen Status und eine nachholbare interaktive Anmeldung.
- Beide npm-Tarballs lassen sich in einem frischen Verzeichnis außerhalb des Workspaces installieren. Das installierte MCP-CLI startet über stdio und HTTP. Mit künstlichen Daten liefern npm-/CLI-Start und Container denselben MCP-Toolvertrag. Ein Originalanhang stimmt nach der Übergabe bytegenau mit der Testquelle überein.
- Der zu veröffentlichende Dateibaum, die npm-Tarballs und der Image-Inhalt werden auf echte Sitzungsdaten, Zugangsdaten, Anhangsinhalte und private Infrastrukturbezüge geprüft.
