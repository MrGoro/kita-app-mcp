# Freigabegrenze (F2)

Abwesenheit, Essensbuchung und Abbestellung verwenden dasselbe Auftragsbuch. Zur Ausführung gehören eine gebundene Vorschau, eine ausdrückliche Entscheidung und ein atomarer Claim. Der reine Lesebetrieb öffnet das Auftragsbuch nicht. [Tool-Vertrag](tool-schnittstelle.md#optionale-schreibwerkzeuge)

## Vertrauensmodell

Über den Standardzugang entscheidet eine Person mit `kitaplus-mcp approve` am interaktiven Terminal. Die Durchsetzung hängt dort am privaten Zustandsordner und am Vertrauen in die Host-Identität. Der separate Chat-Zugang authentifiziert den Host über einen eigenen, nur dem vertrauenswürdigen Gateway zugänglichen Schlüssel. Der Host verantwortet den Nutzerklick. Der Server verlangt dessen Formularantwort zum gebundenen Auftrag und prüft das verifizierte Elternkonto, Werkzeug, Wirkung, Ablauf sowie den Host-Kontext. Die serverseitige Grenze ist lokal geprüft. Das Verhalten in ChatGPT Web und iOS ist noch nicht beobachtet. [Chat-Zugang konfigurieren](mcp-betrieb.md#native-chat-freigabe)

## Auftragsbuch

Node SQLite (`approvals.sqlite`) im privaten Zustandsordner, erzeugt nur bei ausdrücklicher Öffnung; die lesenden Dienste öffnen es nie. Zustände: `proposed → approved|denied` (eine menschliche Entscheidung, endgültig) `→ submitting` (einmaliger Claim) `→ confirmed|rejected|uncertain`.

- `prepare` bindet Konto, Kind, Vorgangsart, exakte normalisierte Wirkung und Ablauf zeitlich unveränderlich; reine Vorbereitungsaufrufe erzeugen keine Sperren.
- `claim` läuft in einer synchronen `BEGIN IMMEDIATE`-Transaktion über Prozesse hinweg: nur ein Anrufer gewinnt. Die exakte Kontozugehörigkeit wird **vor** jeder Statusauswertung geprüft — ein fremdes Konto erfährt auch bei einer Wiederholung auf einem `submitting`-Auftrag weder Status noch Inhalt eines Auftrags. Abgelaufene, nicht freigegebene und veraltete Aufträge (Sachlage-Hash weicht ab) werden abgelehnt, und überlappende `submitting`- oder unklare Aufträge für dasselbe Kind blockieren — Abwesenheit und Essensbuchung für denselben Tag schließen sich aus. Ein `submitting`-Auftrag beantwortet Wiederholungen desselben Kontos konservativ als „in Arbeit“, ohne einen zweiten Claim zu erteilen. Das Buch wiederholt nie automatisch.
- `finalize` schließt mit bestätigt, abgelehnt oder unklar ab; unklare Zeilen bleiben erhalten und blockieren überlappende Aufträge, bis sie nachweislich geklärt werden.
- Die sendende Operation (`submitAbsence`/`submitMealBooking`) liest nach dem Claim frisch ein und baut Payloads aus aktuellen Lesedaten neu auf; Zugangsdaten, PIN, Refresh-Tokens und generierte Upstream-POST-Payloads werden nie gespeichert. Der Standardauftrag läuft nach 15 Minuten ab; abgelaufene Aufträge werden abgelehnt.

## Abbruch bleibt blockiert, bis der Ausgang unabhängig verifiziert ist

Ein Prozess, der zwischen Claim und Abschluss abbricht, hinterlässt die Zeile als `submitting` oder `uncertain`. Diese Zeile bleibt blockierend, bis der Versand **unabhängig verifiziert** wurde: durch Nachschlagen gegen aktuelle, schreibfreie Lesedaten und anschließendes `finalize` mit `confirmed` oder `rejected`. Es gibt keinen Reset und keinen Wiederversand-Weg — ein zweiter Claim ist ausgeschlossen, und das Verwerfen der Zeile würde die einzige Belegstelle dafür entfernen, ob der Versand tatsächlich stattgefunden hat. Blockiert zu bleiben ist damit die einzige Option ohne Risiko eines zweiten Versands; „Ausgang unklar“ ist bewusst keine Abschlussmeldung.
