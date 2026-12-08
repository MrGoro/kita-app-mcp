# Umsetzungsplan für die erste Version

Die erste Version soll Termine, Schließtage, Schwarzes Brett, persönliches Postfach und unveränderte Originalanhänge im ChatGPT-Modellkontext liefern. Sie läuft als TypeScript-CLI/MCP und als ein Docker-Image für `linux/amd64`. Abwesenheiten und Verpflegung stehen im [Folgeplan](../folgefunktionen.md).

## Reihenfolge

| Paket | Ergebnis | Abhängigkeit | Stand |
|---|---|---|---|
| P0 | Repository, Workspaces und lokale Prüfkommandos | Plan | Lokal umgesetzt. |
| P1 | Synthetischer Nachweis für Originaldateien in ChatGPT | P0, Infrastruktur I1 | Bytegenaue MCP-Übertragung und lokale Envelope-Grenze geprüft. Web und mobil offen; [Prüfprotokoll](07-p1-i1-pruefprotokoll.md) vorbereitet. |
| P2 | KitaPlus-Sitzung, Transport und interaktive Anmeldung | P0 | Bibliothek, lokale Probe und produktive CLI synthetisch geprüft. Abgleich mit dem Elternkonto offen. |
| P3 | Kalender und Nachrichten inklusive Referenzen und Originaldownload | P2 | Kalender und [Mitteilungsdienst](09-mitteilungsdienst.md) einschließlich Referenzen und bytegenauem Abruf synthetisch geprüft. |
| P4 | CLI und produktiver MCP-Adapter | P3, für die ChatGPT-Abnahme Ergebnis aus P1 | Vier MCP-Lesetools, CLI, stdio und Streamable HTTP synthetisch geprüft. Modellabnahme in ChatGPT offen. |
| P5 | Container, Compose und CI-Prüfung | P0, für die vollständige Abnahme P4 | GitHub Actions baut und testet den Container und veröffentlicht den geprüften Entwicklungsstand auf GHCR. Sitzungsbetrieb folgt mit P4. |
| P6 | Private Inbetriebnahme und Release-Kandidat | P1, P4, P5, Infrastruktur I2–I3 | Geplant. |

P1, P2 und das lokale Containergerüst können aus P0 unabhängig beginnen. Sie brauchen getrennte Diffs, falls sie gleichzeitig bearbeitet werden. Für Kalender und Nachrichten muss der ChatGPT-Dateipfad noch nicht geklärt sein. Der vollständige Release-Kandidat braucht den Web- und Mobilnachweis.

Für eine separate Umsetzung bündelt [der Client-Arbeitsauftrag](05-api-client.md) die Bibliotheksanteile von P2 und P3 einschließlich lokalem Sitzungsspeicher und einem Prüfbefehl. Die reguläre CLI, der gemeinsame Sitzungsbetrieb von CLI und Dienst und die fachliche Aggregation sind Integrationsaufgaben. Währenddessen kann P1 mit künstlichen Dateien weiterlaufen.

## P0 – Repository und Prüfkommandos

- **Umsetzen.** Zwei npm-Workspaces unter `packages/client` und `packages/mcp` anlegen. Node.js und direkte Abhängigkeiten nach der [Versionsregel](README.md#abhängigkeiten-und-basis-image) wählen. Lockfile, MIT-Lizenz, öffentliche Projektbeschreibung, generische Ignore-Regeln und die Skripte `npm run build`, `npm run typecheck` und `npm test` einrichten. Für den Anfang reichen die npm-Workspaces und der Node-Test-Runner, sofern der erste Build damit sauber läuft.
- **Review.** Ein frischer Checkout kann `npm ci`, Typprüfung, Build und Tests ausführen. Die Bibliothek hat keine Abhängigkeit zum MCP-Paket. In der Repository-Konfiguration stehen Platzhalter oder neutrale Vorgaben. Die produktive Implementation verwendet die aktuell bestätigte stabile SDK-Linie unter ihrem aktuellen Paketnamen.
- **Ergebnis.** Reproduzierbares Gerüst und dokumentierter Versionsstand. Falls das Remote-Repository noch fehlt, kann der komplette lokale Teil bereits geprüft werden. Der CI-Auftrag folgt unter [Infrastruktur I0](03-infrastruktur.md#i0--repository-und-ci).

## P1 – Originaldateien im laufenden Chat

- **Umsetzen.** Einen getrennten synthetischen Testmodus mit zwei festen Dateien bauen. Über den offiziellen TypeScript-MCP-Server eine eingebettete binäre Ressource ausliefern. SHA-256, MIME-Typ, Dateiname und Größe am MCP-Client prüfen. Über einen privaten Testtunnel dasselbe PDF und DOCX in ChatGPT Web und einem neuen mobilen Chat auswerten. Nur bei belegtem Fehlschlag des direkten Pfads die MCP-App-Brücke prüfen. [Prüfplan und Befundformat](01-machbarkeit.md)
- **Review.** Der Testdienst hat keinen KitaPlus-Zugang und keinen Produktionsspeicher. Die abgefragten Prüfwerte stehen ausschließlich in den Dateien. Ein Hashvergleich am MCP-Client und Antworten auf datei-interne Prüfwerte in ChatGPT belegen zwei unterschiedliche Schritte. Eine Vorschau oder ein Download für den Nutzer ist kein Beleg für den Modellzugriff.
- **Ergebnis.** Festgehalten pro Oberfläche und Format: Pfad, Größenbereich, Befund und erforderliche Nutzerinteraktion. Bei Fehlschlag steht die konkrete Grenze im Plan. API-Client und lesende Tools können weiterentwickelt werden, während der betroffene Dateipfad offen bleibt.

## P2 – Sitzung und autorisierter HTTP-Client

- **Umsetzen.** Client A liefert Login, ggf. 2FA, Refresh, den injizierbaren Sitzungs- und Transportvertrag und den verwendbaren lokalen Dateiadapter. Die Integration bedient Login und 2FA per lokaler CLI. Bei gemeinsamem Volume nutzen CLI und Dienst denselben Dateiadapter und teilen Sperre und Speicherformat. Die [KitaPlus-Referenz](../kitaplus-api.md#sitzung) legt die beobachteten Felder fest.
- **Review.** Passwort und Einmalcode erscheinen weder in Argumentlisten noch in Persistenz, Tool-Schemas oder Logs. Zwei gleichzeitige Aufrufe mit abgelaufenem Zugriffstoken lösen einen Refresh aus. Ein rotierter Token übersteht einen Neustart. Bei abgewiesenem Refresh kommt eine klare Aufforderung zur erneuten Anmeldung. Tests erfassen Methoden und Pfade und lassen fachliche POSTs außerhalb der Login-/Refresh-Regeln auffallen.
- **Ergebnis.** Tests für normale Anmeldung, 2FA-Challenge, Erneuerung, Konkurrenz, Wartung und Reauth. Beim autorisierten Live-Test einmal dokumentieren, ob sich Browser- und Tool-Sitzung gegenseitig ablösen. [Kontoabgleich](01-machbarkeit.md#2-konto-und-lesevertrag)

## P3 – Kalender, Mitteilungen und Dateien

- **Umsetzen.** Client B spricht die bestätigten GET-Endpunkte für Termine, Brett, Postfach und Anhänge an und liefert typisierte Daten. Die Integration bildet sie auf die im [Tool-Vertrag](../tool-schnittstelle.md) beschriebenen Modelle ab. Für die quellenübergreifende Suche Titel und Anhangsnamen im begrenzt geprüften Ausschnitt filtern. Für Listen und Suche die tatsächliche Reichweite zurückgeben. Das Konto ergibt sich aus der autorisierten Installation. Vor einem Detail oder Download die Nachricht und ihre Anhangszuordnung im sichtbaren Kontext auflösen.
- **Review.** Fixtures für Monatswechsel, Schließtag, Feiertag, mehrtägigen Termin, leere Liste, Folgeseite, beschädigte Antwort, zwei Kinder und fehlenden Anhang. Der Client verwechselt einen Fehler oder eine abgeschnittene Seite nicht mit einem vollständigen leeren Ergebnis. Eine fremde oder veraltete Anhangsreferenz führt nicht zum direkten Download-Endpunkt. Ein vollständiger berechtigter Anhang entspricht byteweise dem Quell-Fixture.
- **Ergebnis.** Vergleichsprotokoll für einen Terminzeitraum, eine Brettmitteilung, eine persönliche Nachricht und je einen Anhang, soweit verfügbar. Beim echten Postfachabruf Lesestatus und Rückmeldestatus vor und nach dem Aufruf vergleichen. Bei Abweichungen die API-Referenz und die betroffenen Tests korrigieren.

## P4 – CLI und MCP-Adapter

- **Umsetzen.** Vier Lesetools mit klaren Eingabe- und Ausgabeschemas. Anwendungsfälle, Beschreibungen und Rollen der MCP-Funktionen liefert der [MCP-Entwurf](../mcp-design.md#vier-tools-für-die-erste-version). Lokale CLI-Entsprechungen verwenden dieselben Dienste. Streamable HTTP über einen `/mcp`-Endpunkt. Lokales stdio kann hinzukommen, wenn es denselben Tool-Katalog ohne zweite Sitzungslogik verwendet. Der bestätigte Dateipfad transportiert die Originalbytes getrennt von Anzeigename, Typ und Fehlerfeldern.
- **Review.** Tool-Liste, Eingabeprüfung, Struktur, Pagination, Teilfehler und Berechtigung am laufenden Adapter prüfen. Eine Referenz aus der CLI-Liste bleibt für einen separaten CLI-Detailaufruf nutzbar. Tests prüfen beim HTTP-Pfad auch unberechtigte Zugriffe und unzulässige Host-/Origin-Werte. Bei fehlender Dateierlaubnis werden keine Bytes in einem Fehler oder Log ausgegeben.
- **Ergebnis.** Ein automatisierter Connector-Test ruft die vier Werkzeuge per MCP auf. CLI und MCP stimmen für dieselben künstlichen Daten überein. Ein separates Modell-Review zeigt im normalen Chat, ob der Assistent die passenden Quellen abfragt, das konkrete Original findet und Teilergebnisse korrekt einordnet. [Modellfälle](../mcp-design.md#umsetzung-und-abnahme)

## P5 – Container und CI

- **Umsetzen.** Ein Dockerfile für `linux/amd64`, minimale Build-Kontext-Dateien, generisches Compose-Beispiel und Health-Endpunkte. Lauf als unprivilegierter Benutzer und persistenter Sitzungszustand in einem Volume. PR-Prüfungen führen reproduzierbaren Installationsschritt, Build, Typprüfung, Tests und einen Image-Smoketest mit künstlichen Daten aus. [Docker-Betrieb](../docker-betrieb.md#prüfpflicht-vor-der-veröffentlichung)
- **Review.** Aus einem frischen Checkout bauen. Architektur, Bindings und Dateirechte prüfen. Bei Neustart bzw. Containerwechsel bleiben nur die vorgesehenen Sitzungsdaten erhalten. Mithilfe einer künstlichen Sitzung zeigen, dass abgelaufener Zustand verständlich gemeldet wird. Produkttokens und private Konfiguration sind für Build und Tests entbehrlich.
- **Ergebnis.** Verifizierter Compose-Start und ein geprüftes Entwicklungsimage aus GHCR. Der öffentliche Release und das private Deployment folgen in P6.

## P6 – Betrieb und Release-Abnahme

- **Umsetzen.** Den getesteten Image-Digest im privaten Deployment eintragen. Das Elternkonto interaktiv am Ziel einrichten. Auswahl des richtigen privaten Plugins, Verbindungsschutz, Web- und Mobilabnahme durchführen. Dokumentation zu lokalem Start, Anmeldung, Wiederanmeldung, Update, Rückrollen und Abschalten vervollständigen. [Infrastruktur und Betriebsabnahme](03-infrastruktur.md)
- **Review.** Die Ablehnung ohne passende Berechtigung und das Abschalten der Verbindung prüfen. Autorisiert sind je ein Kalender-, Postfach- und Originaldateiabruf erfolgreich. Testresultate aus echten Konten bleiben privat. Repository, npm-Tarballs und OCI-Image auf versehentlich enthaltene Betriebsdaten prüfen.
- **Ergebnis.** Nachvollziehbarer Release-Kandidat mit Build- und Testnachweisen, bestätigtem Dateipfad und privater Inbetriebnahme. Für einen veröffentlichten Release werden anschließend der geprüfte Quellstand und dessen Artefakte verwendet.
