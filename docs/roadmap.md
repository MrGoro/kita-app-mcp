# MVP und Ausbaustufen

> **Historischer Entwurf (Planungsstand).** Dieser Entwurf beschreibt die Ausgangslage der Planung, nicht den umgesetzten Stand. Der umgesetzte Vertrag steht im [Tool-Vertrag](tool-schnittstelle.md), Entscheidungen und Umsetzungshistorie in [Designentscheidungen](entscheidungen.md) und [Implementierungsplänen](implementierung/README.md).

## Vereinbarter erster nutzbarer Umfang

Termine und Schließtage, Schwarzes Brett und persönliches Postfach mit Volltext. ChatGPT erhält PDF- und Word-Anhänge als unveränderte Dateien zur eigenen Verarbeitung. Codex und der MCP Inspector eignen sich für den frühen lokalen Test. Die Abnahme der ersten Version schließt ChatGPT mobil und das generische Docker-Image ein. Der erste reale Test nutzt ein Elternkonto mit einem Kind.

| Frage aus dem Alltag | Verhalten im MVP |
|---|---|
| „Wann hat die Kita bis Ende Januar geschlossen und welche Termine stehen an?“ | Zeitraum abdecken. Schließtage, Feiertage und Veranstaltungen unterscheidbar ausgeben, auch bei mehrtägigen Einträgen. |
| „Was kam diese Woche, und wo müssen wir antworten?“ | Brett und persönliches Postfach gemeinsam listen. Strukturierte Frist oder Rückmeldung zeigen, wenn vorhanden. Unklare oder im Anhang genannte Fristen anhand des Originals erläutern. |
| „Was müssen wir zum Ausflug mitbringen? Das steht im Elternbrief.“ | Das Original der passenden Mitteilung an ChatGPT übergeben. Der Assistent kann die Angabe aus der Datei belegen und nennt Titel, Datum und Datei. |
| „Was steht auf der letzten Seite des Elternbriefs?“ | Ausgewähltes Original in den Gesprächskontext übernehmen und die Antwort aus der letzten Seite ableiten. |

## Reihenfolge

1. **Dateipfad und Konto prüfen.** Die native Übergabe mit künstlichen Dateien im privaten ChatGPT-Plugin zuerst nachweisen. Beim Live-Test am Eltern-Zugang Anmeldeverfahren, Session-Konflikt, Module und übliche Dateiformate überprüfen.
2. **Erste Version.** TypeScript-API-Client, CLI und MCP mit Kalender, Mitteilungen und Originaldateien. Lokal und im Container denselben Dienst prüfen. ChatGPT Web und mobil über einen privaten Tunnel abnehmen. Falls die KitaPlus-Anmeldung eine bestehende PWA-Sitzung ablöst, ist ein zusätzlich von der Einrichtung freigeschaltetes Elternkonto eine Option für den Dauerbetrieb.
3. **Open-Source-Release.** Beide Pakete und das Docker-Image mit versionierten Artefakten, synthetischen Testdaten und generischer Anleitung zum lokalen und selbst betriebenen Start vorbereiten. [Docker und Veröffentlichung](docker-betrieb.md)
4. **Gezielte Erweiterungen.** Zuerst lesende Verpflegungsdaten. Parallel lässt sich mit künstlichen Daten die Nutzerfreigabe für spätere Schreibwerkzeuge prüfen. Abwesenheit und Essensbuchung erhalten jeweils Vorschau, geprüfte Übermittlung und Rückprüfung. Die Reihenfolge zwischen den beiden Schreibfunktionen richtet sich nach den belegten Kita-Regeln und ihrem Nutzen. [Fachplan für Abwesenheiten und Verpflegung](folgefunktionen.md#reihenfolge-und-abnahme)

## Abnahmekriterien

- Normale und bei Bedarf Zwei-Faktor-Anmeldung. Der laufende Dienst hält und erneuert seine Sitzung über einen Neustart hinweg. Eine von außen beendete Sitzung führt zu einer verständlichen Aufforderung zur erneuten Anmeldung.
- Kalender stimmt für einen Monat mit der PWA überein, einschließlich Monatswechsel, Schließtag, Feiertag und ganztägigem oder mehrtägigem Termin. Leere und unvollständige Ergebnisse sind unterscheidbar.
- Eine Brettmitteilung und eine private Nachricht sind im Tool auffindbar. Volltext, Rückmeldestatus und Anhangsbezug stimmen mit der PWA überein. Vor und nach reinen Abrufen bleiben Lesestatus und Rückmeldestatus unverändert.
- Ein repräsentatives PDF und eine repräsentative Word-Datei erreichen den ChatGPT-Host vollständig als Dateien. Im Web und mobil beantwortet der Assistent eine Frage zu einer Angabe am Ende sowie zu einer Tabelle. Eine Scan-Seite oder ein altes Word-Format wird als Testfall ergänzt, wenn es bei üblichen Anhängen vorkommt. Eine reproduzierbare Grenze führt zu einer gezielten Anpassung.
- Der SHA-256 der ausgelieferten Datei stimmt mit dem KitaPlus-Download überein. Ein Anhang kann nur über eine sichtbare und autorisierte Mitteilung geladen werden. Fehlende Dateien und Übergabegrenzen werden als solche gemeldet.
- CLI und Codex führen dieselben lokalen Leseabfragen aus. Im neuen mobilen Chat sind Postfachtext und Anhang erst nach erlaubter Verbindung zugänglich. Der gleiche Zugriff schlägt nach Widerruf fehl. Tests mit synthetischen Daten decken ein weiteres Kind und unterschiedliche Zuordnungen ab.
- Das Docker-Image startet mit beispielhafter Konfiguration aus einem frischen Checkout. Ein neuer Container nutzt das bestehende private Sitzungsvolume weiter. Repository und veröffentlichte Artefakte sind frei von privater Infrastruktur und Live-Daten.

## Was während der ersten Arbeitspakete geprüft wird

| Entscheidung | Auswirkung |
|---|---|
| Repräsentative Dokumente und Dateigrößen | Ein mehrseitiges PDF und eine typische Word-Datei, bei Bedarf ein Scan oder altes `.doc`. Daraus folgen die konkreten Abnahmedateien. |
| Originalpfad in ChatGPT mobil | Mit Testdateien feststellen, ob ChatGPT eine binäre Ressource aus dem Tool-Ergebnis selbst verarbeitet. Nur falls nötig die Datei über die MCP-App-Brücke übergeben. |
| Sitzung des Testkontos | Anmeldeverfahren, zweite Freischaltung bei Bedarf und Lebensdauer des Refresh-Tokens. Prüfen, ob Tool und PWA gleichzeitig genutzt werden können. |
| Öffentliche Namen | API-Client, MCP und Docker-Image sind gesetzt. Paket- und Registry-Namen können bis zur Veröffentlichung Platzhalter bleiben. |
| Verhalten späterer Schreibfunktionen | Kindwahl, Pflichtangaben, Essensstorno bei Abwesenheit, PIN, Fristen, Währung/Preis und Umgang mit doppelten oder unklaren Aufträgen. Dafür ist kein Schreibversuch in der ersten Version erforderlich. |

[Prüfplan für die Dateiübergabe](implementierung/01-machbarkeit.md) · [Umsetzungsplan](implementierung/02-erste-version.md) · [Infrastruktur](implementierung/03-infrastruktur.md) · [Review](implementierung/04-review.md)
