# Folgefunktionen für Abwesenheiten und Verpflegung

## Ein Elternkonto und mehrere Kinder

Die Eltern-App lädt `kinder[]` und ordnet die Einträge zu Elternkonto, Einrichtung und ggf. Verpflegungskonto zu. Für Essensdaten nutzt die Referenzintegration `kindId` zusammen mit `elternkontoId`. Im Abwesenheitsformular erlaubt die PWA Mehrfachauswahl. Der Umfang hängt von den Kindern, Einrichtungen und Modulen ab, die der Zugang tatsächlich sieht. Getestet wurde hier nur der öffentliche Client-Code. Die Community-Integration dokumentiert einen praktischen Test mit einem Kind. [PWA](https://eltern.kitaplus.de/app.js) · [Verpflegungsabruf in HA](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/coordinator.py#L278-L287) · [HA-README](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/README.md)

Der erste Live-Test nutzt das vorhandene Konto mit einem Kind. Für zwei Kinder verwenden die Vertragstests synthetische Profile mit unterschiedlichen Einrichtungen, Modulstatus und Verpflegungszuordnungen. Ein Verpflegungskonto kann ein eigenes Bezugsobjekt sein und wird nicht über den Kindernamen identifiziert. Bei mehreren passenden Kindern fordert ein Schreib-Tool eine eindeutige Auswahl. In der ersten Ausbaustufe gilt ein Auftrag für ein Kind. Stapelaktionen sind ein eigener Anwendungsfall.

## Verpflegung lesen

Die erste Verpflegungsfunktion soll die Frage „Für welche Tage ist bereits Essen gebucht?“ verlässlich beantworten. Dazu pro Kind und Zeitraum über `GET /vpp/bestelldaten` abrufen und pro Tag die aktiven Bestellungen mit Mahlzeit und Variante anzeigen. Stornierte Bestellungen, ein leeres Angebot und ein fehlgeschlagener Abruf erhalten unterschiedliche Status. Bestellbarkeit und Frist sind zusätzliche Angaben, sofern sie aus der KitaPlus-Antwort und den Regeln der Einrichtung zuverlässig ableitbar sind.

Den Kontostand getrennt über `GET /vpp/verpflegungskonten` abfragen. Ausgabe mit Betrag, Währung, Abrufzeit und zugehörigem Konto. Bank- und Zahlungsdetails kommen für diesen Zweck nicht ins Tool-Ergebnis. Erste Abnahme mit der Eltern-App für eine Woche durchführen und prüfen, ob überhaupt Bestellungen und ein Guthabenkonto freigeschaltet sind. [KitaPlus-API-Referenz](kitaplus-api.md#lesezugriffe)

## Abwesenheit melden

Vorgeschlagener erster Ablauf für „Melde mein Kind morgen bei der Kita ab“.

1. Das Kind und die lokalen Kalendertage aus der Anfrage ermitteln. Die von der Kita angebotene Kategorie auswählen bzw. abfragen. Freitext wird nur übermittelt, wenn er benötigt und ausdrücklich angegeben ist.
2. Vorschau mit Kind, Datum oder Zeitraum, Kategorie und betroffenen Essensbestellungen anzeigen. In der PWA gibt es einen eigenen Bestätigungsschritt für Abbestellungen. Falls die API eine Abwesenheitsmeldung mit Essensstorno koppelt, umfasst die Freigabe beide Wirkungen. Die genaue Wahlmöglichkeit ist am eigenen Zugang zu prüfen.
3. Nach expliziter Freigabe genau den geprüften Auftrag senden und den gemeldeten Zeitraum anschließend erneut abrufen. Eine noch erforderliche PIN wird in einem geschützten Eingabepfad verarbeitet. Bei Zeitüberschreitung zuerst den aktuellen Stand prüfen und den Ausgang ggf. als unklar anzeigen.

Offen sind Pflichtfelder je Kategorie, inklusive Datumsgrenzen, Abwesenheiten für einen Teil des Tages, Bearbeiten oder Widerrufen, Fehler pro Kind sowie Verhalten an Schließtagen. Fokus sind ganze Kalendertage und neue Meldungen. Testmeldungen erfordern eine ausdrücklich dafür vorgesehene Umgebung oder einen freigegebenen echten Vorgang. Eine Probe kann sonst eine Nachricht an die Kita oder eine Essensänderung auslösen.

## Essen buchen

Vorgeschlagener erster Ablauf für „Buche Donnerstag Mittagessen“.

1. Das Kind und den Tag eindeutig bestimmen. Frisch abrufen, ob bereits ein Essen aktiv gebucht ist und welche Varianten die Kita als bestellbar meldet. Bei mehreren zulässigen Varianten die Auswahl klären.
2. Vorschau mit Kind, Datum, Variante, Preis soweit verfügbar, und konkreter Wirkung anzeigen. Bestehende Buchungen werden erkannt. Für jede Änderung oder Stornierung ist eine eindeutige Freigabe der tatsächlich beabsichtigten Wirkung erforderlich.
3. Nach der Freigabe die Bestellbarkeit erneut prüfen und die bestätigte Buchung senden. Ergebnis durch erneuten Abruf der Tagesbestellung abgleichen. Nach Netzwerkfehler zunächst nachsehen, ob die Buchung übernommen wurde. Sobald der Ausgang unklar ist, den Auftrag nicht automatisch wiederholen.

Start mit einzelnen Tagen und neuen Buchungen. Mehrere Tage, Umbuchung, Abbestellung, Standardwoche und Gastkinder folgen bei Bedarf. Unklar sind PIN-Pflicht der eigenen Kita, serverseitige Regeln gegen Doppelbestellungen, Preisangaben und etwaige Teilfehler. [Beobachtete API-Aufrufe](kitaplus-api.md#kinder-und-spätere-schreibvorgänge)

## Grundsatz für spätere Schreib-Tools

Die Installation startet mit Lesezugriff. Schreib-Tools werden später gezielt aktiviert. Vorschau und Ausführung verwenden eine kurzlebige Auftragsreferenz, die Kind, Konto, Datum und Inhalt bindet. So kann der Nutzer die Wirkung prüfen und der Server verhindert, dass eine Wiederholung oder ein zwischenzeitlich geänderter Auftrag ungeprüft bei KitaPlus landet. Am Ende werden bestätigter Erfolg, abgelehnter Auftrag und unklarer Ausgang unterschiedlich dargestellt.
