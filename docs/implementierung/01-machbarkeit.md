# Prüfplan vor der ersten Implementierung

Das lokale Testprogramm liefert beide Originale als eingebettete MCP-Ressourcen. Die Abnahme in ChatGPT Web und mobil steht aus. Die [Befunde](#lokaler-nachweis) ergänzen den [Umsetzungsplan](02-erste-version.md).

## 1. Vollständige Anhänge in ChatGPT

Ein kleiner TypeScript-MCP-Testserver genügt. Die Dateien werden künstlich erzeugt und enthalten Prüfwerte, die ausschließlich in den Dateien stehen. Tool-Beschreibung, Name und Rückgabemetadaten enthalten diese Werte nicht.

| Vorbereitung | Prüfschritt | Abnahme |
|---|---|---|
| Künstliches PDF mit Angaben am Anfang und Ende, einer Tabelle und einer Seite ohne Textschicht. Künstliche DOCX-Datei mit Tabelle und Wert im letzten Abschnitt. | Ressource als Binärinhalt liefern. SHA-256 der Quelldatei mit dem vom MCP Inspector aus dem Ergebnis dekodierten Inhalt vergleichen. | Identische Bytes, Dateiname und korrekter MIME-Typ. |
| Dieselben Dokumente im privaten Plugin. | Über den Tunnel in ChatGPT Web und mobil nach den datei-internen Prüfwerten fragen. Als Kontrollversuch kann dieselbe Datei manuell an einen neuen Chat angehängt werden. | ChatGPT findet die Prüfwerte aus dem Tool-Anhang. Die Kontrolle hilft, eine Grenze im Dateitransport von einer Grenze des Modells oder Formats zu unterscheiden. |
| Binäre Übergabe scheitert im direkten Tool-Ergebnis. | Dasselbe Original als eingebettete Ressource über `ui/update-model-context` prüfen. Host-Fähigkeiten, Oberfläche und benötigten Interaktionsschritt festhalten. | Das Modell nutzt die Datei im Gespräch, gegebenenfalls nach Nutzerwahl und einem weiteren Turn. |
| Repräsentative Größen und Dateitypen. | Ein größeres Original durch den bestätigten Pfad schicken. Bei einem Fehler Host-Limit, Tunnel-Limit und Format separat bestimmen. | Normale Anhänge kommen vollständig an. Größere oder nicht verarbeitbare Dateien liefern einen nachvollziehbaren Fehler. |

Für jede geprüfte Variante werden Client, Dateityp, Größe, Hash, sichtbarer Modellzugriff und Ergebnis festgehalten. Bei Erfolg entfällt eine eigene Inhaltspipeline. Bei einer reproduzierbaren Lücke wird gezielt entschieden, welche Transport- oder Formatänderung sie behebt. [Dateipfade und Grenzen](../mcp-betrieb.md#vollständige-anhänge-in-chatgpt)

### Lokaler Nachweis

Das Testtool heißt `kita_test_get_original`. Es nimmt das Format `pdf` oder `docx` entgegen und liefert das Original im Feld `content[].resource.blob`. Die Tests prüfen Dateiname, MIME-Typ, Größe und SHA-256 nach der Base64-Dekodierung mit dem offiziellen MCP-Client. Die Testdateien liegen unter [`packages/mcp/fixtures`](../../packages/mcp/fixtures).

| Datei | Umfang | Bytes | SHA-256 |
|---|---|---:|---|
| PDF | Text, Tabelle, reine Bildseite und Abschlussvermerk auf der letzten Seite | 17.839 | `e2dfb138b534d1d6fac9a2f85707b5e63a10a41a4da6b4abc8fe93fee4b2dd9c` |
| DOCX | Text, Tabelle und Abschlussvermerk im letzten Abschnitt | 36.926 | `e96c2747ad41096c5ba8c21e92ff3e5361268077082c71946d776450fb896899` |

Die Hashes stimmen über stdio, lokales Streamable HTTP und Streamable HTTP im amd64-Container. Die PDF-Bildseite besitzt keine Textschicht. Die ChatGPT-Probe soll die Abholcodes aus den Tabellen, die Werkstatt-Nummer aus der PDF-Bildseite und die Abschlussvermerke aus beiden Dokumenten abfragen. Die erwarteten Werte stehen ausschließlich in den Dateien.

Der Nachweis lässt sich mit `npm run verify:originals` reproduzieren. Der Befehl prüft beide Dateien über stdio und Streamable HTTP mit dem offiziellen MCP-Client, misst die exakte HTTP-JSON-RPC-Antwort und stellt sicher, dass die Prüfwerte nicht in Tool-Metadaten oder `structuredContent` stehen. Beobachtet: PDF 17.839 B, Antwort 24.038 B; DOCX 36.926 B, Antwort 49.600 B; Antwortkanal jeweils `content[0].resource.blob`. `npm run verify:originals:large` prüft zusätzlich ein aus dem PDF erzeugtes, etwa 6,1 MB großes Original; die Antwort lag mit rund 8,14 MB unter dem 10-MiB-Tunnel-Limit. Die Host-Prüfung in ChatGPT Web und mobil ist offen; Einrichtung, Prompts und Matrix stehen im [P1/I1-Prüfprotokoll](07-p1-i1-pruefprotokoll.md). Obergrenzen und die optionale MCP-App-Brücke bleiben bis zur beobachteten Host-Prüfung offen. [Startanleitung](../../README.md#synthetischen-mcp-dienst-starten)

## 2. Konto und Lesevertrag

1. Nach den automatisierten Tests führt der Nutzer den [Live-Check](05-api-client.md#live-abgleich-beim-nutzer) im eigenen Terminal mit einem freigeschalteten Eltern-Zugang aus. Anmeldeart, Zwei-Faktor-Bedarf, Verhalten einer bestehenden PWA-Sitzung und Reauth nach Ablauf festhalten, soweit beobachtet. Teilbar sind die Prüfergebnisse und bereinigte Fehlercodes.
2. Ein Kind, Kalender über einen Monatswechsel, je eine Nachricht aus Brett und Postfach und ihre Anhänge mit der PWA vergleichen. Lesestatus und Rückmeldung vor und nach dem Abruf prüfen. Beteiligte Module und bekannte Einschränkungen kurz dokumentieren.
3. Ein synthetisches Mehrkinder-Fixture mit zwei Kindern, unterschiedlichen Gruppen/Einrichtungen und getrennten Verpflegungszuordnungen aufnehmen. Anhand der Daten belegen, dass die Zuordnung für spätere Abwesenheiten und Essen ohne Änderung des Kontomodells möglich ist.
4. Die erste Runde nutzt nur Leseaufrufe und Sitzungsverwaltung. Dokumentieren, welche späteren VPP- und Abwesenheitsprüfungen ein geeignetes Konto oder eine vorgesehene Testumgebung brauchen.

## Ergebnis

Die Prüfungen liefern den bestätigten Dateiübergabepfad, die relevanten Dateiformate, die Betriebswahl für die KitaPlus-Sitzung und offene Antwortformate der Browser-API. Dateiserver, API-Client und Docker bleiben im Entwurf unabhängig von einer ChatGPT-seitigen Lösung.
