# Prüfplan vor der ersten Implementierung

Status geplant. Die Dateiübergabe wird früh geprüft, damit der [Umsetzungsplan](02-erste-version.md) den auf dem Zielclient bestätigten Pfad verwenden kann.

## 1. Vollständige Anhänge in ChatGPT

Ein kleiner TypeScript-MCP-Testserver genügt. Die Dateien werden künstlich erzeugt und enthalten Prüfwerte, die ausschließlich in den Dateien stehen. Tool-Beschreibung, Name und Rückgabemetadaten enthalten diese Werte nicht.

| Vorbereitung | Prüfschritt | Abnahme |
|---|---|---|
| Künstliches PDF mit Angaben am Anfang und Ende, einer Tabelle und einer Seite ohne Textschicht. Künstliche DOCX-Datei mit Tabelle und Wert im letzten Abschnitt. | Ressource als Binärinhalt liefern. SHA-256 der Quelldatei mit dem vom MCP Inspector aus dem Ergebnis dekodierten Inhalt vergleichen. | Identische Bytes, Dateiname und korrekter MIME-Typ. |
| Dieselben Dokumente im privaten Plugin. | Über den Tunnel in ChatGPT Web und mobil nach den datei-internen Prüfwerten fragen. Als Kontrollversuch kann dieselbe Datei manuell an einen neuen Chat angehängt werden. | ChatGPT findet die Prüfwerte aus dem Tool-Anhang. Die Kontrolle hilft, eine Grenze im Dateitransport von einer Grenze des Modells oder Formats zu unterscheiden. |
| Binäre Übergabe scheitert im direkten Tool-Ergebnis. | Dasselbe Original als eingebettete Ressource über `ui/update-model-context` prüfen. Host-Fähigkeiten, Oberfläche und benötigten Interaktionsschritt festhalten. | Das Modell nutzt die Datei im Gespräch, gegebenenfalls nach Nutzerwahl und einem weiteren Turn. |
| Repräsentative Größen und Dateitypen. | Ein größeres Original durch den bestätigten Pfad schicken. Bei einem Fehler Host-Limit, Tunnel-Limit und Format separat bestimmen. | Normale Anhänge kommen vollständig an. Größere oder nicht verarbeitbare Dateien liefern einen nachvollziehbaren Fehler. |

Für jede geprüfte Variante werden Client, Dateityp, Größe, Hash, sichtbarer Modellzugriff und Ergebnis festgehalten. Bei Erfolg entfällt eine eigene Inhaltspipeline. Bei einer reproduzierbaren Lücke wird gezielt entschieden, welche Transport- oder Formatänderung sie behebt. [Dateipfade und Grenzen](../mcp-betrieb.md#vollständige-anhänge-in-chatgpt)

## 2. Konto und Lesevertrag

1. Lokales Login für einen freigeschalteten Eltern-Zugang prüfen. Anmeldeart, Zwei-Faktor-Bedarf, Verhalten einer bestehenden PWA-Sitzung und Reauth nach Ablauf festhalten.
2. Ein Kind, Kalender über einen Monatswechsel, je eine Nachricht aus Brett und Postfach und ihre Anhänge mit der PWA vergleichen. Lesestatus und Rückmeldung vor und nach dem Abruf prüfen. Beteiligte Module und bekannte Einschränkungen kurz dokumentieren.
3. Ein synthetisches Mehrkinder-Fixture mit zwei Kindern, unterschiedlichen Gruppen/Einrichtungen und getrennten Verpflegungszuordnungen aufnehmen. Anhand der Daten belegen, dass die Zuordnung für spätere Abwesenheiten und Essen ohne Änderung des Kontomodells möglich ist.
4. Die erste Runde nutzt nur Leseaufrufe und Sitzungsverwaltung. Dokumentieren, welche späteren VPP- und Abwesenheitsprüfungen ein geeignetes Konto oder eine vorgesehene Testumgebung brauchen.

## Ergebnis

Die Prüfungen liefern den bestätigten Dateiübergabepfad, die relevanten Dateiformate, die Betriebswahl für die KitaPlus-Sitzung und offene Antwortformate der Browser-API. Dateiserver, API-Client und Docker bleiben im Entwurf unabhängig von einer ChatGPT-seitigen Lösung.
