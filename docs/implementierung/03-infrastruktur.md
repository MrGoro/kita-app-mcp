# Infrastruktur und Inbetriebnahme

Die Infrastruktur besteht aus Repository und Build, einem isolierten ChatGPT-Testaufbau und dem späteren privaten Dauerbetrieb. Das Repository liefert generische Build- und Compose-Dateien. Konkrete Zielsysteme, Konten und Secrets bleiben in einer getrennten Betreiberkonfiguration.

## I0 – Repository und CI

1. Das GitHub-Repository enthält seit [P0](02-erste-version.md#p0--repository-und-prüfkommandos) den Quellstand.
2. Der [CI-Workflow](../../.github/workflows/ci.yml) installiert mit Lockfile, prüft Typen und führt die synthetischen Tests auf `ubuntu-24.04` aus. Der [Container-Smoketest](../../scripts/smoke-container.sh) prüft für den Build zusätzlich Architektur, Benutzer, Healthcheck, Bearer-Zugriff und bytegenauen Anhangstransport.
3. Nach erfolgreichen Tests auf `main` erhält der Publish-Job dasselbe geprüfte Image aus dem Build-Job. Er veröffentlicht es auf GHCR und prüft den Pull anhand des Registry-Digests. Der Build-Job und Pull Requests laufen mit Leserechten. Der private Betrieb verwendet die geprüfte Digest-Referenz.
4. Nach der MVP-Abnahme folgen die Veröffentlichung beider Pakete auf npm und die Release-Tags für das geprüfte AMD64-Image auf GHCR. [Release-Workflow und Erstveröffentlichung](../docker-betrieb.md#release-auf-ghcr-und-npm)

**Abnahme.** Der CI-Lauf prüft einen frischen Checkout ohne Betriebssecrets. Bei einem Push auf `main` enthält die Zusammenfassung des Publish-Jobs die auf GHCR geprüfte Image-Referenz. [GitHub-Anleitung zum Image-Publishing](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)

## I1 – Privater ChatGPT-Test mit synthetischen Dateien

| Schritt | Einrichtung | Nachweis |
|---|---|---|
| I1.1 | Testhost mit Docker/Compose oder einem lokalen Node-Prozess wählen. Das Testprogramm aus P1 auf einem separaten Dienst/Port starten. Ein Container nutzt den privaten Compose-Netzpfad. | Der Testserver beantwortet einen lokalen MCP-Aufruf mit künstlichen Dateien. Er hat keinen KitaPlus-Zugang und keinen Produktionsspeicher. |
| I1.2 | In OpenAI Platform einen eigenen Testtunnel für die tatsächlich genutzte Platform-Organisation und den ChatGPT-Workspace anlegen bzw. passend zuordnen. Ein eigener Runtime-Key erhält `Tunnels Read + Use`. Anlegen oder Bearbeiten benötigt `Tunnels Read + Manage`. | Die Zielidentität sieht den vorgesehenen Tunnel im ChatGPT-Setup. Der Key wird als Runtime-Secret übergeben. |
| I1.3 | Den aktuell geprüften `tunnel-client` an den privaten MCP-Endpunkt anbinden. Er braucht ausgehend HTTPS zu OpenAI und Zugriff auf den internen MCP-Dienst. Ein eigener interner Dienstschlüssel beschränkt den direkten Zugriff. | `tunnel-client doctor`, Bereitschaft und aktive Verbindung geprüft. Ein direkter MCP-Aufruf ohne passende Berechtigung schlägt fehl. |
| I1.4 | In ChatGPT Web ein privates Test-Plugin installieren. In einem neuen Web- und Mobil-Chat die Prüfwerte aus PDF und DOCX abfragen. | Für beide Oberflächen liegt ein Befund aus [P1](02-erste-version.md#p1--originaldateien-im-laufenden-chat) vor. Der Test lässt sich durch Trennen des Plugins und Stoppen des Testdienstes entfernen. |

Der Testaufbau kann auf demselben Host wie der spätere Dienst laufen. Er bleibt durch eigene Konfiguration, Tunnel und künstliche Daten getrennt. Web und mobil verwenden das Zielkonto. Für interaktiven Login, Mehrfaktor oder Zustimmung wechselt die Bedienung bei Bedarf an den Kontoinhaber. Die generische Profilvorlage, lokale Prüfkommandos und die Matrix für Web und mobil stehen im [P1/I1-Prüfprotokoll](07-p1-i1-pruefprotokoll.md). Am 7. Dezember 2026 war in der Ausführungsumgebung kein autorisierter Tunnel-Zugang vorhanden; I1.2 bis I1.4 und die Host-Prüfung sind deshalb offen. [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [ChatGPT-Verbindung und Tests](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## I2 – Privater KitaPlus-Dauerbetrieb

1. Auf dem Zielhost Docker/Compose, `linux/amd64`, ausgehendes HTTPS zu KitaPlus und OpenAI sowie den lokalen Netzpfad feststellen. Die vorhandene private Compose-Verwaltung kann die generische Vorlage verwenden. Betriebswerte kommen aus einer separaten privaten Datei oder Secret-Verwaltung.
2. Den in P5 geprüften Image-Digest im privaten Stack setzen. Einen eigenen Dienst, eigenes Volume für den Sitzungsstand und ein internes Compose-Netz anlegen. Auf dem Standardpfad ist keine öffentliche Portweiterleitung nötig. Host- und Origin-Prüfung sowie Dienstschlüssel kontrollieren.
3. Bei laufendem Dienst die initiale oder erneute KitaPlus-Anmeldung interaktiv ausführen. UID, Verzeichnisrechte und Sitzungszustand nach Containerwechsel prüfen. Ob die PWA- und Dienstsitzung parallel laufen, stammt aus der Live-Probe in P2.
4. Einen vom Test getrennten privaten Tunnel mit eigenem Runtime-Key und dem vorgesehenen ChatGPT-Konto verbinden. Die Zuordnung zum einzigen erlaubten Elternprofil dokumentieren. Bevor echte Daten freigegeben werden, den direkten Negativtest ohne Service-Berechtigung und die Beschränkung der ChatGPT-Verbindung prüfen. Wenn die Kontogrenze im gewählten Setup nicht nachweisbar ist, die MCP-Identität vor der Datenfreigabe eindeutig absichern, etwa per OAuth.
5. In Web und mobil je eine Terminabfrage, eine private Mitteilung und einen tatsächlichen Originalanhang abrufen. Den Browserstatus beim reinen Postfachabruf vergleichen. In der privaten Dokumentation nur die zur Abnahme nötigen Befunde halten.

**Abnahme.** Container und Tunnel sind bereit. Ein nicht berechtigter Zugriff gelangt nicht zur Datei. Ein berechtigter Aufruf verwendet das Original in ChatGPT. Ein Neustart erhält die Sitzung, und ein ungültiges Token erzeugt Reauth statt eines stillen Passwortversuchs. [Konfiguration und Laufzeit](../docker-betrieb.md)

## I3 – Update, Rückrollen und Abschalten

- **Update.** Neuen Digest aus Build/Review übernehmen, bisherigen Digest und private Konfiguration als Rückkehrpunkt festhalten. Lifecycle und die drei repräsentativen MCP-Abrufe aus I2 prüfen.
- **Rückrollen.** Vorherigen Digest mit demselben Sitzungsvolume starten, soweit das Sitzungsformat kompatibel bleibt. Ein inzwischen serverseitig rotierter Token wird nicht blind durch eine alte Sicherung ersetzt. Bei verlorener Sitzung neu anmelden.
- **Abschalten.** Plugin-Verbindung trennen und den privaten Tunnel stoppen. Für einen dauerhaften Rückbau Tunnel- und Dienstschlüssel widerrufen. Den bereits angeforderten Inhalt im Chat und die lokal gespeicherten Installationsdaten nach den jeweils geltenden Einstellungen behandeln.

**Abnahme.** Rückkehr zum vorherigen Image ist mit künstlichen Daten einmal geprüft. Nach Abschalten scheitert der Remote-Aufruf. Die öffentliche Release-Strecke behält ihre generischen Beispiele unabhängig vom privaten Zielhost.
