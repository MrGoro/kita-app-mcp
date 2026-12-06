# Technische Referenz der KitaPlus-Eltern-API

Stand 6. Dezember 2026. Das Frontend [kitaplus eltern](https://eltern.kitaplus.de/) verwendet laut [Laufzeitkonfiguration](https://eltern.kitaplus.de/config.json) die Basis-URL `https://eappbroker.kitaplus.de`.

**PWA** bezeichnet Befunde aus dem öffentlichen App-Client. **HA** bezeichnet tatsächlich im geprüften Home-Assistant-Client verwendete Aufrufe. **Notizen** bezeichnet ergänzende Angaben aus der Community-Dokumentation. Konkrete Antworten des eigenen Elternkontos stehen aus. [Öffentlicher App-Client](https://eltern.kitaplus.de/app.js) · [HA-Client](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/client.py) · [API-Notizen des HA-Projekts](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/docs/api.md)

## Sitzung

| Zweck | Aufruf und Felder | Belegt durch |
|---|---|---|
| Anmeldung | `POST /app/login_check` mit JSON `username`, `password`, `rememberMe`, `authCode`, `clientInfo`. PWA ergänzt bei gewählter Sprache `_locale`. Erfolg enthält `token` (JWT), `refresh_token` und optional Ablauf-/TTL-Felder. | PWA, HA, Notizen |
| Zwei-Faktor | `twoFaRequired` und `twoFaMethod` signalisieren TOTP oder E-Mail-Code. Nutzer gibt den Code ein, der beim nächsten manuellen Login-Schritt als `authCode` mitgeht. | PWA, HA |
| Datenzugriff | `Authorization: Bearer <JWT>`. HA sendet außerdem `X-Requested-With: XMLHttpRequest`. Die PWA setzt am Backend `X-Eapp-Brand`. Welche Zusatzheader Pflicht sind, bleibt offen. | PWA, HA |
| Erneuerung | `POST /app/refresh_token` als Formular mit `refresh_token`, `rememberMe`, `withUser` und `clientInfo` als JSON-String. Die PWA sendet zusätzlich `appHash` und ggf. `_locale`. Der HA-Client verwendet hierfür keinen `appHash`. Der Server kann einen neuen Refresh-Token liefern. | PWA, HA |
| Abmeldung | `POST /benutzer/logout` ist in der PWA vorhanden. Die Auswirkungen auf andere Sitzungen sind offen. | PWA |
| Passkey | Die PWA hat eigene WebAuthn-Aufrufe. Der HA-Client implementiert Passwort und optionale Zwei-Faktor-Challenges. | PWA, HA |

`clientInfo` beschreibt das Gerät. HA verwendet eine feste Kennung für seine eigene Installation. Die tatsächlich erforderlichen Felder, Rückgabefelder für Sperren und Wartung, Ablaufzeiten sowie das Verhalten beim Wechsel zwischen Geräten sind im späteren Test festzuhalten. Die PWA erneuert die Sitzung bei Bedarf. Der HA-Client serialisiert die Erneuerung und speichert einen rotierten Refresh-Token sofort, da der vorherige ungültig sein kann. [HA-Sitzungslogik](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/client.py#L105-L248)

## Lesezugriffe

| Bereich | HTTP-Aufruf | Relevante Parameter und Antwortfelder | Evidenz |
|---|---|---|---|
| Termine, Schließtage, Feiertage | `GET /termin/getTermine` | `month` (1–12), `year`, `openEnd`, `page`, `start`, `limit`. HA nutzt `openEnd=1`. Einträge in `data[]` mit `id`, `einrichtungId`, `name`, `startdatum`, `enddatum`, `istSchliesstag`, `istFeiertag`. | PWA, HA, Fixture |
| Schwarzes Brett | `GET /orga_nachrichten/index` | `page`, `start`, `limit`. `data[]` mit `id`, `datum`, `titel`, `text`, `anhaenge`, im Fixture zusätzlich `ende`, `einrichtungId`, `projektgruppeId`. | PWA, HA, Fixture |
| Persönliches Postfach | `GET /nachrichten/getNachrichten` | `page`, `start`, `limit`. Empfängereintrag mit `id`, `abrufDatum`, `istBeantwortet`. Verschachtelt `nachricht` mit Titel, Text, Datum, Rückmeldefrist, `istBestaetigungspflichtig` und Anhängen. | PWA, HA, Fixture |
| Kontoidentität | `GET /benutzer/get_own` | HA entnimmt ausschließlich `data.id`. Abruf für Termin- und Brettlisten ist erst bei einem konkreten Bedarf einzuplanen. | PWA, HA |
| Einrichtungen und Kinder | `GET /benutzer/get_einrichtungen_kinder` | Die Antwort enthält `kinder[]` auf oberster Ebene. HA liest etwa `id`, `istVppAktiv`, `elternkonto.id`, Einrichtungsdetails, Gruppen und Öffnungszeiten. Die Antwort kann weitere persönliche Daten enthalten. | PWA, HA, Fixture |
| Einrichtungen und Freischaltungen | `/benutzer/get_benutzereinrichtungen`, `/kind/istfreischaltungnotwendig`, `/kind/istvppfreischaltungdatumnotwendig` | Mögliche Eingaben für spätere Modulerkennung. Verfügbarkeit und Antworten offen. | PWA, Notizen |
| Brett-Anhang | `GET /orga_nachrichten/get_file` | `orgAnhangId`. JSON mit `data` als Base64, `type`, `filename` und ggf. `success`. | PWA, HA |
| Postfach-Anhang | `GET /nachrichten/get_file` | `anhangId`. Gleiches Basisformat wie beim Brett-Anhang. | PWA, HA |
| Einrichtungsdatei | `/einrichtung/get_datei_content` | Eigener Aufruf für Einrichtungsdateien. | PWA, Notizen |
| Verpflegungskonten | `GET /vpp/verpflegungskonten` | `data[]` mit u. a. `id`, `istAktiv`, `kontostand`. Antwort kann Bankverbindungsdaten enthalten. | PWA, HA |
| Speiseplan und Bestellstatus | `GET /vpp/bestelldaten` | `kindId`, `elternkontoId`, `startdatum` und `enddatum` als `YYYY-MM-DD`, `ignoriereSchliesstage`. Gastpfad mit `vppKontoId` laut Notizen. HA wertet `data[0].tage[]` mit `mahlzeitArten[].varianten[]` aus. Varianten enthalten z. B. `istBestellbar`, `istAbbestellbar`, `bestellung.istAbbestellt`. | PWA, HA (Kindpfad), Fixture, Notizen |
| Verpflegungsregeln | `GET /vpp/einrichtungen/index` | `data[].vppEinrichtungseinstellungen` enthält Fristen auch als Texte, etwa `bestellfristEinzelText`, `abbestellfristEinzelText`, `fristSonstigesText`. Feiertags- und Werktagsregeln können je Einrichtung abweichen. | PWA, HA, Fixture |
| Weitere Verpflegungsdaten | `GET /vpp/buchungen`, `GET /vpp/einrichtungen/essensplan`, `GET /vpp/standardwochen`, `/vpp/bestelldatenKalender` | Kontobewegungen, Plan als Datei (laut Notizen `elternkontoId`, `woche`, `jahr`), Standardwoche und VPP-Kalender. Für den MVP ohne Verpflegung entbehrlich. | PWA, Notizen, Buchungs-Fixture |
| Abwesenheiten | `GET /abwesenheitsmeldung/getAbwesenheitsmeldungen` | Liste unter `data`; das geprüfte Fixture enthält eine leere Liste. Parameter und tatsächliche Felder offen. Möglicherweise Gesundheitsdaten. | PWA, Notizen, leeres Fixture |

Quellen für die Felder und die Grenzen der vorhandenen Beispiele. [Typen](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/models.py) · [Leseaufrufe und Parsing](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/client.py#L276-L377) · [Anonymisierte Fixtures](https://github.com/dbl-mm/ha-kitaplus/tree/2b6e47fdf048384211e6327dc857bed808534cbd/tests/fixtures)

## Verhalten für einen robusten Client

- Listenantworten nutzen häufig `data[]` und `total`. `success` kann fehlen, etwa im Termin-Fixture. Ein HTTP-200 mit `success: false`, ein Wartungshinweis und ein fehlendes Pflichtfeld müssen als unterschiedliche Befunde erkennbar bleiben. [Termin-Fixture](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/tests/fixtures/termine.json) · [Fehlerpfade im HA-Client](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/api/client.py#L162-L274)
- HA liest bei Brett und Postfach jeweils die erste Seite und für den Kalender den aktuellen und folgenden Monat. Der eigene Vertrag muss prüfen, ob Folgeseiten, Trefferreihenfolge und `total` verlässlich sind. Monatsübergreifende Termine anhand der Quell-ID innerhalb der Einrichtung zusammenführen und an den Grenzen gegen die PWA vergleichen. [HA-Abruflogik](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/coordinator.py#L265-L295)
- Für ganztägige und mehrtägige Termine ist die Bedeutung von Start und Ende zu klären. HA interpretiert beispielsweise Mitternacht bis Mitternacht oder 23:59 als ganztägig. Feiertag und Kita-Schließtag bleiben im eigenen Modell getrennte Merkmale. Ein leerer Kalender sagt allein nichts über Öffnungszeiten oder Betreuung aus. [Kalenderabbildung in HA](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/calendar.py)
- Postfachtexte und Brettbeiträge können formatiert sein. Explizite Rückmeldefrist und vorgesehener Status kommen aus strukturierten Feldern, soweit vorhanden. Der Klartext eines Beitrags kann weitere Hinweise enthalten, liefert aber keinen belastbaren Status einer Rückmeldung. Die PWA markiert Nachrichten mit einem separaten Schreibaufruf. [Rückmeldelogik in HA](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/helpers.py#L187-L197) · [App-Client](https://eltern.kitaplus.de/app.js)

## Kinder und spätere Schreibvorgänge

- Die PWA liest `kinder[]` und iteriert über die Einträge. Jedes Kind hat eigene IDs und eine Zuordnung zu `elternkonto` und Einrichtung. Zusätzlich werden Verpflegungskonten separat geladen. Das HA-Fixture enthält ein Kind. Der HA-Koordinator lädt Bestelldaten je Kind mit aktivem Verpflegungsmodul und vorhandenem Elternkonto. [PWA](https://eltern.kitaplus.de/app.js) · [HA-Fixture](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/tests/fixtures/get_einrichtungen_kinder.json) · [HA-Koordinator](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/custom_components/kitaplus/coordinator.py#L265-L295)
- Das Abwesenheitsformular ruft `/abwesenheitsmeldung/saveAbwesenheit` auf. Die Kinderwahl erlaubt mehrere Einträge, und der Formular-Client serialisiert die gewählten IDs für `kindId` als JSON-Array. Im selben Ablauf gibt es eine gesonderte Bestätigung für betroffene Essensbestellungen und ggf. eine PIN. Eingaberegeln und tatsächliche Seiteneffekte wurden noch nicht mit einem Konto getestet. [PWA](https://eltern.kitaplus.de/app.js)
- Der Bestell-Client ruft `POST /vpp/bestellungen` mit einem ausgewählten Kind, zugehörigem `elternkontoId`, Bestelldaten und optionaler PIN auf. Die PWA behandelt sowohl Erfolgsantworten als auch PIN-Anforderungen. Der Bestellvertrag, Stornoregeln und Verhalten bei unklarem Ausgang stehen zur Verifikation aus. [PWA](https://eltern.kitaplus.de/app.js) · [HA-API-Notizen](https://github.com/dbl-mm/ha-kitaplus/blob/2b6e47fdf048384211e6327dc857bed808534cbd/docs/api.md)

Der MVP erlaubt fachlich lesende Aufrufe und die für Login und Erneuerung erforderlichen POSTs. Der geplante Ablauf für Abwesenheiten und Essensbestellungen steht unter [Folgefunktionen](folgefunktionen.md).
