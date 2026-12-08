# Folgefunktionen für Abwesenheiten und Verpflegung

> **Historisches Design- und Arbeitsdokument.** Designbegründungen und Abnahmegeschichte für Abwesenheiten und Verpflegung. Der umgesetzte Vertrag beider Funktionen steht im [Tool-Vertrag](tool-schnittstelle.md), die Freigabemeschanik in der [Freigabegrenze F2](freigabe-f2.md).

Designentwurf für die Zeit nach dem lesenden MVP. Die folgenden Verträge leiten sich aus konkreten Elternfragen ab. Toolnamen und Freigabeoberfläche sind Vorschläge. Der [MCP-Entwurf](mcp-design.md) beschreibt die gemeinsamen Prinzipien.

## Ein Elternkonto und mehrere Kinder

Die Eltern-App lädt `kinder[]` und ordnet die Einträge zu Elternkonto, Einrichtung und ggf. Verpflegungskonto zu. Für Essensdaten nutzt die Referenzintegration `kindId` zusammen mit `elternkontoId`. Im Abwesenheitsformular erlaubt die PWA Mehrfachauswahl. Der Umfang hängt von den Kindern, Einrichtungen und Modulen ab, die der Zugang tatsächlich sieht. Getestet wurde hier nur der öffentliche Client-Code. Die Community-Integration dokumentiert einen praktischen Test mit einem Kind. [PWA](https://eltern.kitaplus.de/app.js) · [Verpflegungsabruf in HA](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/coordinator.py#L278-L287) · [HA-README](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/README.md)

Der erste Live-Test nutzt das vorhandene Konto mit einem Kind. Für zwei Kinder verwenden die Vertragstests synthetische Profile mit unterschiedlichen Einrichtungen, Modulstatus und Verpflegungszuordnungen. Ein Verpflegungskonto kann ein eigenes Bezugsobjekt sein und wird nicht über den Kindernamen identifiziert. Bei mehreren passenden Kindern fordert ein Schreib-Tool eine eindeutige Auswahl. In der ersten Ausbaustufe gilt ein Auftrag für ein Kind. Stapelaktionen sind ein eigener Anwendungsfall.

Die Tool-Aufrufe akzeptieren eine optionale `child_ref`. Ein eindeutig passendes Kind kann der Server aus dem zugänglichen Profil ermitteln. Bei mehreren passenden Kindern liefert er erlaubte Auswahloptionen mit verständlichen Namen und Angaben zur Einrichtung, soweit zur Unterscheidung nötig. Ist ein bestimmtes Kind gemeint und das Modul dafür nicht verfügbar, bleibt die Auswahl bei diesem Kind. Der Kontostand bezieht sich auf ein Verpflegungskonto. Bei mehreren passenden Konten folgt eine eigene Auswahl über `meal_account_ref`. Der Server prüft jede Referenz erneut im autorisierten Kontext.

## Verpflegung lesen

Die erste Verpflegungsfunktion soll die Frage „Für welche Tage ist bereits Essen gebucht?“ verlässlich beantworten. Dazu pro Kind und Zeitraum über `GET /vpp/bestelldaten` abrufen und pro Tag die aktiven Bestellungen mit Mahlzeit und Variante anzeigen. Stornierte Bestellungen, ein leeres Angebot und ein fehlgeschlagener Abruf erhalten unterschiedliche Status. Bestellbarkeit und Frist sind zusätzliche Angaben, sofern sie aus der KitaPlus-Antwort und den Regeln der Einrichtung zuverlässig ableitbar sind.

Den Kontostand getrennt über `GET /vpp/verpflegungskonten` abfragen. Ausgabe mit Betrag, Währung, Abrufzeit und zugehörigem Konto. Bank- und Zahlungsdetails kommen für diesen Zweck nicht ins Tool-Ergebnis. Erste Abnahme mit der Eltern-App für eine Woche durchführen und prüfen, ob überhaupt Bestellungen und ein Guthabenkonto freigeschaltet sind. [KitaPlus-API-Referenz](kitaplus-api.md#lesezugriffe)

| Vorgeschlagenes Tool | Eingabe | Ergebnis für den Assistenten |
|---|---|---|
| `kita_list_meal_bookings` | `from`, `to` als lokale Kalendertage, optional `child_ref` aus der erlaubten Auswahl, optional `view` mit `detail` (Standard) oder `summary`. | Geprüfter Zeitraum, Kind, Abrufzeit und ein Status je Tag. Aktive Buchungen enthalten Mahlzeit und Variante. Ein belegter Tag ohne aktive Buchung, eine Stornierung, ein belegter Tag ohne Angebot und ein nicht prüfbarer Tag bleiben unterscheidbar; eine Stornierung gilt nie als Buchung. Bestellbarkeit oder Frist nur bei belegter Angabe. Zusätzlich die kompakte Übersicht `summary` mit gezählten, sortierten Datums-Gruppen (gebucht, storniert, `openOrderable` nur bei ausdrücklich bestellbarem Angebot auf Mahlzeitart und Variante sowie nicht vergangenem Tag in `Europe/Berlin`, `openOther`, kein Angebot, unverifiziert, unvollständig); `view=summary` liefert nur diese Übersicht ohne Tagesdetails. |
| `kita_get_meal_balance` | Optional `meal_account_ref` aus der erlaubten Auswahl. | Aktueller Betrag mit Währung, sofern belegt, Anzeigename des Kontos und Abrufzeit. Ein Guthaben von null ist ein Ergebnis. Fehlende Freischaltung, fehlende Währungsangabe oder Abrufstörung werden sichtbar gemacht. |

„Für welche Tage fehlt noch Essen?“ ist ein Vergleich der aktiven Buchungen im geprüften Zeitraum. Ein nicht prüfbarer Tag bleibt offen. „Was kostet Donnerstag das Essen?“ kann erst beantwortet werden, wenn das gewählte Angebot einen Preis trägt. Ein Guthaben wird für die reine Statusabfrage nur bei Bedarf zusätzlich abgerufen.

## Abwesenheit melden

Vorgeschlagener erster Ablauf für „Melde mein Kind morgen bei der Kita ab“.

1. Das Kind und die lokalen Kalendertage aus der Anfrage ermitteln. Die von der Kita angebotene Kategorie auswählen bzw. abfragen. Freitext wird nur übermittelt, wenn er benötigt und ausdrücklich angegeben ist.
2. Vorschau mit Kind, Datum oder Zeitraum, Kategorie und betroffenen Essensbestellungen anzeigen. In der PWA gibt es einen eigenen Bestätigungsschritt für Abbestellungen. Wenn die Einrichtung die Wahl anbietet, legt der Nutzer die gewünschte Wirkung auf das Essen fest. Bei einer Kopplung umfasst die Freigabe beide Wirkungen. Sobald die Wirkung auf bestehende Bestellungen für diesen Fall unklar bleibt, endet der Ablauf bei der Vorschau. Die genaue Wahlmöglichkeit ist am eigenen Zugang zu prüfen.
3. Nach expliziter Freigabe genau den geprüften Auftrag senden und den gemeldeten Zeitraum anschließend erneut abrufen. Bei einem Essensstorno wird jede Wirkung getrennt geprüft und gemeldet. Eine noch erforderliche PIN braucht einen geschützten Eingabepfad außerhalb der Modellargumente. Bei Zeitüberschreitung zuerst den aktuellen Stand prüfen und einen nicht auflösbaren Ausgang als unklar anzeigen.

Offen sind Pflichtfelder je Kategorie, inklusive Datumsgrenzen, Abwesenheiten für einen Teil des Tages, Bearbeiten oder Widerrufen, Fehler pro Kind sowie Verhalten an Schließtagen. Fokus sind ganze Kalendertage und neue Meldungen. Testmeldungen erfordern eine ausdrücklich dafür vorgesehene Umgebung oder einen freigegebenen echten Vorgang. Eine Probe kann sonst eine Nachricht an die Kita oder eine Essensänderung auslösen.

| Vorgeschlagenes Tool | Eingabe | Ergebnis für den Assistenten |
|---|---|---|
| `kita_prepare_absence` | `from`, `to`, optional `child_ref` und eine vom Server angebotene `category_ref`, Freitext nur bei ausdrücklicher Angabe. | Rückfrage zur Auswahl oder prüfbare Vorschau mit Zeitraum, Kind, Kategorie und bekannter Wirkung auf vorhandene Meldungen und Essen. Ein bereits abgedeckter Zeitraum kann direkt als bestehend ausgewiesen werden. Für einen ausführbaren Vorschlag stellt der Server eine kurzlebige `action_ref` bereit. |
| `kita_submit_absence` | `action_ref` und die nachweisbare Nutzerfreigabe über den gewählten Host-Pfad. | Ergebnis für Abwesenheit und etwaigen Essensstorno je Wirkung. Bei bestehender Meldung, geänderter Lage, Ablehnung oder unklarem Ausgang erhält der Assistent einen eindeutigen Status und Handlungshinweis. |

Für den ersten Ablauf genügt der Abwesenheitsabruf als interner Schritt zur Vorschau und Verifikation. Ein eigenes Suchwerkzeug für frühere Abwesenheiten kommt bei einem konkreten Bedarf hinzu.

## Essen buchen

Vorgeschlagener erster Ablauf für „Buche Donnerstag Mittagessen“.

1. Das Kind und den Tag eindeutig bestimmen. Frisch abrufen, ob bereits ein Essen aktiv gebucht ist und welche Varianten die Kita als bestellbar meldet. Bei mehreren zulässigen Varianten die Auswahl klären.
2. Vorschau mit Kind, Datum, Variante, Preis soweit verfügbar, und konkreter Wirkung anzeigen. Bestehende Buchungen werden erkannt. Für jede Änderung oder Stornierung ist eine eindeutige Freigabe der tatsächlich beabsichtigten Wirkung erforderlich.
3. Nach der Freigabe die Bestellbarkeit erneut prüfen und die bestätigte Buchung senden. Ergebnis durch erneuten Abruf der Tagesbestellung abgleichen. Nach Netzwerkfehler zunächst nachsehen, ob die Buchung übernommen wurde. Sobald der Ausgang unklar ist, den Auftrag nicht automatisch wiederholen.

Start mit einzelnen Tagen und neuen Buchungen. Mehrere Tage, Umbuchung, Abbestellung, Standardwoche und Gastkinder folgen bei Bedarf. Unklar sind PIN-Pflicht der eigenen Kita, serverseitige Regeln gegen Doppelbestellungen, Preisangaben und etwaige Teilfehler. [Beobachtete API-Aufrufe](kitaplus-api.md#kinder-und-spätere-schreibvorgänge)

| Vorgeschlagenes Tool | Eingabe | Ergebnis für den Assistenten |
|---|---|---|
| `kita_prepare_meal_booking` | `date` als lokaler Kalendertag, optional `child_ref` und eine vom Server angebotene `offer_ref`. | Bestehende Buchung, Auswahl verfügbarer Varianten oder Vorschau mit Kind, Datum, Mahlzeit, Variante, Preis soweit bekannt und Bestellwirkung. Ein ausführbarer Vorschlag enthält eine kurzlebige `action_ref`. |
| `kita_submit_meal_booking` | `action_ref` und die nachweisbare Nutzerfreigabe über den gewählten Host-Pfad. | Bestätigte, bereits bestehende, abgelehnte oder ungeklärte Buchung. Bei geändertem Angebot, Preis oder Frist wird eine neue Vorschau benötigt. Die bestätigte Tagesbuchung bleibt anschließend über das Lesetool abrufbar. |

Bei mehreren Varianten führt die Vorschau zur Auswahl. Die Buchung für einen Tag mit aktiver Bestellung endet zunächst beim vorhandenen Ergebnis. Eine ausdrücklich gewünschte Änderung ist ein späterer eigener Ablauf.

Umgesetzt ist der isolierte Dienst `MealBookingService` (`packages/mcp/src/meal-booking-service.ts`) mit `prepareMealBooking`/`submitMealBooking`: ein Kind und ein Tag, Frischprüfung gegen aktive Buchungen, unklare Nachweise (Buchungsstatus, Storno, Bestellbarkeit auf Mahlzeit und Variante, Preis und ID), überlappende oder unverifizierbare Abwesenheiten, danach kurzlebiger Freigabeauftrag im gemeinsamen ApprovalLedger (`operation: meal-booking`) mit demselben internen Kind-Schlüssel wie der Abwesenheitsdienst — eine bestätigte oder unklare überlappende Abwesenheit blockiert die Buchung über die gemeinsame Überschneidungserkennung. Der Preis wird exakt als Dezimalstring angezeigt, ohne erfundene Währung. Nach Freigabe wird erneut geprüft (Kind, Abwesenheit, Angebot, Preis), atomar reserviert und genau einmal über `prepareMealOrder`/`sendMealOrder` gesendet; bestätigt wird nur durch passende Rücklesung. PIN-Ende gilt als sicher nicht geschrieben und geht an die Eltern-App; unsicherer Ausgang bleibt blockierend und wird nie automatisch wiederholt. Fristen sind in der Client-Vertragsschicht nicht typisiert und können nur als sichere Ablehnung beim Senden sichtbar werden (dokumentierte Einschränkung). MCP-Tool-Registrierung und CLI-Flag folgen als eigener Adapter-Schritt.

## Grundsatz für spätere Schreib-Tools

Die Installation startet mit Lesezugriff. Schreibtools werden erst aktiviert, wenn der Nutzer die konkrete Wirkung in einem nachgewiesenen Bestätigungspfad freigeben kann und der Server diese Freigabe prüfen kann. Vorschau und Ausführung verwenden eine kurzlebige Auftragsreferenz, die Identität, Kind, Konto, Datum und Inhalt bindet. Ein vom Modell gesetztes Bestätigungsfeld belegt keine Nutzerfreigabe. Der Server prüft den Auftrag, seinen aktuellen Stand und eine mögliche Wiederholung vor der Übermittlung an KitaPlus. Bestätigter Erfolg, abgelehnter Auftrag und unklarer Ausgang werden unterschiedlich dargestellt. [MCP-Design](mcp-design.md#berechtigungen-und-wirkungen)

Die Vorbereitung darf KitaPlus lesen und einen lokalen Vorschauauftrag erzeugen. Das Schreiben im Elternkonto ist eine eigene Operation. Freigabepfad, Tool-Annotationen und Wiederholungseigenschaften werden am tatsächlichen Ablauf geprüft. Wiederholung desselben Auftrags muss den gespeicherten Zustand liefern oder dessen Ausgang klären können. Ein Timeout allein erlaubt keine zweite Übermittlung. Überschneidende Aufträge für dasselbe Kind und dieselbe Wirkung brauchen eine Koordination, solange der erste ausgeführt oder geklärt wird. Nach veränderter Sachlage wird die alte Freigabe verworfen. [OpenAI-Leitfaden zum Tool-Design](https://developers.openai.com/plugins/plan/tools) · [MCP-Tool-Rückfragen](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#input-required-tool-results)

## Reihenfolge und Abnahme

| Paket | Umfang und Voraussetzung | Abnahme |
|---|---|---|
| F1 – Verpflegung lesen | Client und beide MCP-Lesewerkzeuge umgesetzt. | MCP-Vertragstests prüfen mehrere Kinder und Konten, Guthaben null, Kontowahl und unvollständige Tage. Der Client wurde auch gegen das anonymisierte Beispiel der Referenzintegration geprüft. Der Abgleich einer Woche mit der eigenen PWA steht aus. |
| F2 – Machbarkeit für Freigabe und Rückprüfung | Synthetischen Bestätigungsablauf auf Web und Mobil prüfen. Pro Schreibfunktion Pflichtfelder, Nebenwirkungen, PIN und einen belastbaren Rücklesepfad belegen. | Nur eine überprüfbare Nutzerfreigabe für die konkrete Vorschau erlaubt die Ausführung. Doppelklick, abgelaufene Freigabe, Start nach Neustart und Vortäuschen der Freigabe durch den Assistenten sind geprüft. |
| F3 – Abwesenheit | Nach F2 neue ganztägige Meldungen für ein Kind. Wenn Essen betroffen sein kann, muss der benötigte Zugriff auf Bestellungen und Storno für diesen Fall geklärt sein. | Meldung für „morgen“ mit richtiger Zeitzone und Kindwahl. Tests unterscheiden schon gemeldet, gemeldet mit Storno, Teilerfolg und unklaren Ausgang. |
| F4 – Essen buchen | Nach F1 und F2 eine neue Bestellung für ein Kind und einen Tag. | Variante, Preis und Bestehen der Buchung werden korrekt zurückgelesen. Fristablauf, Preisänderung und unklarer Ausgang führen zu einer erklärbaren Reaktion. |

Im Modell-Review kommt je ein Chat ohne Toolnamen hinzu. „An welchen Tagen fehlt Essen und wie viel Guthaben ist da?“ nutzt die beiden Lesetools. „Melde mein Kind morgen ab“ zeigt bei zwei passenden Kindern zuerst eine Auswahl und bei betroffenen Bestellungen die konkrete Essenswirkung. „Buche Donnerstag Mittagessen“ liefert bei bereits aktiver Buchung den aktuellen Stand. Bei mehreren Varianten sieht der Nutzer zuerst die Auswahl. Die Bestätigungstests starten mit einem Fake-Upstream.
