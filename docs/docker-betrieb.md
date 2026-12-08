# Docker-Betrieb und Veröffentlichung

Das Docker-Image gehört zur ersten Version. Es enthält den TypeScript-API-Client und den MCP-Dienst aus demselben Quellstand und lässt sich lokal bauen. Für den Start ist ein einziges versioniertes OCI-Image für `linux/amd64` vorgesehen.

## Laufzeit und Konfiguration

| Bereich | Geplanter Standard |
|---|---|
| Build | Multi-Stage-Build für `linux/amd64` mit aktuell überprüftem Node.js-LTS-Basis-Image und eingechecktem Lockfile. Im Laufzeit-Image liegen die kompilierten Pakete und deren Produktionsabhängigkeiten. [Versionsprüfung](implementierung/README.md#abhängigkeiten-und-basis-image) |
| Prozess | Startet den produktiven MCP-Dienst (`serve http`) als eigenen, unprivilegierten Benutzer. Beendet sich bei `SIGTERM` kontrolliert. Für Diagnose und interaktive Anmeldung steht das gleiche CLI-Kommando im Image bereit; der synthetische Fixture-Dienst bleibt als expliziter Befehl (`fixture serve`) verfügbar. |
| Netzwerk | Ein generisches Compose-Beispiel startet den Dienst auf Streamable HTTP unter `/mcp` im privaten Compose-Netz und veröffentlicht keinen Host-Port. Ein optionaler Tunnel-Client erreicht ihn über den Servicenamen. Der normale Compose-Bridgebetrieb erlaubt ausgehendes HTTPS zu KitaPlus und zum Tunnel-Anbieter. Ein lokaler Test kann den Port gezielt nur an Loopback des Hosts veröffentlichen. |
| Konfiguration | Vorgesehene Parameter sind `KITAPLUS_BIND_HOST`, `KITAPLUS_PORT`, `KITAPLUS_STATE_DIR`, `KITAPLUS_MCP_HOSTS`, `KITAPLUS_MCP_TOKEN_FILE`, `KITAPLUS_ABSENCE_TOOLS` und `KITAPLUS_MEAL_BOOKING_TOOLS`. Der reguläre lokale Start bindet an Loopback, das Container-Profil bindet innerhalb des Containers. Jeder `/mcp`-Aufruf braucht den Bearer-Token auch auf Loopback; Browser-Origins werden pauschal abgelehnt, erlaubte `Host`-Werte kommen aus `KITAPLUS_MCP_HOSTS`. `KITAPLUS_ABSENCE_TOOLS` (`1`, `true` oder `on`) registriert zusätzlich die opt-in-Tools `kita_prepare_absence` und `kita_submit_absence`, `KITAPLUS_MEAL_BOOKING_TOOLS` (gleiche Werte, unabhängiges Opt-in) die Tools `kita_prepare_meal_booking` und `kita_submit_meal_booking`; beide teilen das eine Freigabe-Register desselben Zustandsordners. Ohne die Variablen bleibt der Katalog die sechs Lese-Tools. Die Variablen allein gewähren nie Schreibzugriff: gesendet wird nur eine vorher mit `kitaplus-mcp approve` im selben Zustandsordner freigegebene Meldung oder Bestellung. |
| Sitzung | Ein privates Volume unter `/data` enthält Sitzung, Installationsschlüssel und Sperrdaten; es gehört dem Image-Benutzer `node` und übersteht einen Containerwechsel. Dateirechte sind auf den Dienstbenutzer begrenzt. Reauth erfolgt über einen interaktiven CLI-Lauf mit demselben Volume und derselben Sitzungssperre. Passwort und Einmalcode werden zur Laufzeit eingegeben. |
| Secrets | Dienstschlüssel werden über Runtime-Dateien eingebunden. Der optionale Tunnel hat einen eigenen Laufzeitschlüssel und eigenen Dienst. Registry-Zugang, Tunnel-ID, Eltern-Zugang und Sitzungstoken werden außerhalb des Quellstandes konfiguriert. |
| Gesundheit und Logs | `/healthz` prüft den Prozess lokal. `/readyz` prüft Initialisierung und Zugriff auf den konfigurierten Zustand, ohne regelmäßig die KitaPlus-Anmeldung auszulösen. Der authentifizierte CLI-Status steht für Details zur Eltern-Sitzung zur Verfügung. Logs verwenden stdout/stderr mit technischen Betriebsdaten. |
| Anhänge | Der Dienst lädt nur ausgewählte Originale und hält sie für die Übergabe kurz im Speicher. Das Volume dient dem Sitzungszustand. Ein Neustart soll keinen Anhangscache erfordern. |

[Offizielles Node.js-Image](https://hub.docker.com/_/node) · [Docker Build Best Practices](https://docs.docker.com/build/building/best-practices/) · [Compose-Secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

## GitHub Actions und GHCR

Der [Workflow](../.github/workflows/ci.yml) baut das `linux/amd64`-Image auf GitHub Actions und führt den Container-Smoketest für Pull Requests und `main` aus. Ein separater Publish-Job übernimmt auf `main` genau das geprüfte Image aus dem CI-Artefakt und verwendet das interne `GITHUB_TOKEN` für GHCR. Er prüft den Abruf per Digest und vergleicht die Image-ID mit dem geprüften Build.

Der Registry-Pfad leitet sich aus dem jeweiligen GitHub-Repository ab. `main` führt zum aktuellen geprüften Entwicklungsstand. `sha-<vollständiger Commit-SHA>` ordnet das Image einem Quellstand zu. Für Betrieb und Rückrollen eignet sich die vollständige Digest-Referenz aus der Zusammenfassung des Publish-Jobs. [Start mit Compose](../README.md#image-aus-ghcr-starten)

Für den öffentlichen MVP-Release sind passende Versionstags für die npm-Pakete und das OCI-Image vorgesehen.

Die Anleitung arbeitet mit einem leeren lokalen Checkout und dokumentiert Anmeldung, Volume, Portbindung, Update und erneute Anmeldung. Das Beispiel für einen privaten Tunnel ist ein optionaler Bestandteil. Öffentliche Dateien, Container-Layer und Release-Artefakte enthalten ausschließlich synthetische Beispiele, neutrale Servicenamen und Platzhalter. Private Hostnamen, Verzeichnisse, Konten, Live-Logs und eigene Deployments werden außerhalb des Repositorys geführt.

## Abnahme vor dem Tag

- Das Image lässt sich aus einem frischen Checkout für `linux/amd64` bauen und starten. Architektur, Prozessbenutzer, Healthchecks und Dienstbeendigung sind geprüft.
- Die Standard-Compose-Konfiguration veröffentlicht keinen Host-Port. Der dokumentierte lokale Zugriff bindet an Loopback. Der private Tunnel ist separat schaltbar. Autorisierte und nicht autorisierte MCP-Aufrufe werden unterschieden.
- Ein Containerwechsel behält den Sitzungsstand im privaten Volume. Ein fehlender oder abgelaufener Zustand erzeugt einen verständlichen Status und eine nachholbare interaktive Anmeldung.
- In Tests mit künstlichen Daten liefern npm-/CLI-Start und Container denselben MCP-Toolvertrag. Ein Originalanhang stimmt nach der Übergabe bytegenau mit der Testquelle überein.
- Der zu veröffentlichende Dateibaum, die npm-Tarballs und der Image-Inhalt werden auf echte Sitzungsdaten, Zugangsdaten, Anhangsinhalte und private Infrastrukturbezüge geprüft.
