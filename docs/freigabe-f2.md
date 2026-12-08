# Lokale Freigabegrenze (F2)

Diese Freigabegrenze ist die Sicherheitsbasis der beiden optionalen Schreibwerkzeuge (`kita_prepare_absence`/`kita_submit_absence` hinter `KITAPLUS_ABSENCE_TOOLS`, `kita_prepare_meal_booking`/`kita_submit_meal_booking` hinter `KITAPLUS_MEAL_BOOKING_TOOLS`; Details im [Tool-Vertrag](tool-schnittstelle.md)). `packages/mcp/src/approvals.ts` (Auftragsbuch) und der CLI-Befehl `kitaplus-mcp approve --ref REF` bilden sie ab. Der reine Lesebetrieb registriert keine Schreibwerkzeuge und öffnet den Freigabespeicher nie. Weder eine Auftragsreferenz, noch ein Modell-Boolean, noch ein Token in HTTP- oder Tool-Signatur gibt eine Freigabe; Umgebungs-Flags allein gewähren ebenfalls keinen Schreibzugriff.

## Vertrauensmodell

Freigeben kann nur eine vertrauenswürdige Person auf dem Host oder in der Docker-Konsole mit Dateizugriff auf den privaten Zustandsordner. Der CLI-Befehl verlangt ein echtes Terminal; ein TTY erzwingt nur den interaktiven Ablauf und belegt keine echte Person, wenn ein Agent dieselbe Host-Identität kontrolliert und selbst ein PTY starten kann. Die Bestätigung über den nativen ChatGPT-Freigabepfad ist **nicht verifiziert** und bleibt offen.

## Auftragsbuch

Node SQLite (`approvals.sqlite`) im privaten Zustandsordner, erzeugt nur bei ausdrücklicher Öffnung; die lesenden Dienste öffnen es nie. Zustände: `proposed → approved|denied` (eine menschliche Entscheidung, endgültig) `→ submitting` (einmaliger Claim) `→ confirmed|rejected|uncertain`.

- `prepare` bindet Konto, Kind, Vorgangsart, exakte normalisierte Wirkung und Ablauf zeitlich unveränderlich; reine Vorbereitungsaufrufe erzeugen keine Sperren.
- `claim` läuft in einer synchronen `BEGIN IMMEDIATE`-Transaktion über Prozesse hinweg: nur ein Anrufer gewinnt. Die exakte Kontozugehörigkeit wird **vor** jeder Statusauswertung geprüft — ein fremdes Konto erfährt auch bei einer Wiederholung auf einem `submitting`-Auftrag weder Status noch Inhalt eines Auftrags. Abgelaufene, nicht freigegebene und veraltete Aufträge (Sachlage-Hash weicht ab) werden abgelehnt, und überlappende `submitting`- oder unklare Aufträge für dasselbe Kind blockieren — Abwesenheit und Essensbuchung für denselben Tag schließen sich aus. Ein `submitting`-Auftrag beantwortet Wiederholungen desselben Kontos konservativ als „in Arbeit“, ohne einen zweiten Claim zu erteilen. Das Buch wiederholt nie automatisch.
- `finalize` schließt mit bestätigt, abgelehnt oder unklar ab; unklare Zeilen bleiben erhalten und blockieren überlappende Aufträge, bis sie nachweislich geklärt werden.
- Die sendende Operation (`submitAbsence`/`submitMealBooking`) liest nach dem Claim frisch ein und baut Payloads aus aktuellen Lesedaten neu auf; Zugangsdaten, PIN, Refresh-Tokens und generierte Upstream-POST-Payloads werden nie gespeichert. Der Standardauftrag läuft nach 15 Minuten ab; abgelaufene Aufträge werden abgelehnt.

## Abbruch bleibt blockiert, bis der Ausgang unabhängig verifiziert ist

Ein Prozess, der zwischen Claim und Abschluss abbricht, hinterlässt die Zeile als `submitting` oder `uncertain`. Diese Zeile bleibt blockierend, bis der Versand **unabhängig verifiziert** wurde: durch Nachschlagen gegen aktuelle, schreibfreie Lesedaten und anschließendes `finalize` mit `confirmed` oder `rejected`. Es gibt keinen Reset und keinen Wiederversand-Weg — ein zweiter Claim ist ausgeschlossen, und das Verwerfen der Zeile würde die einzige Belegstelle dafür entfernen, ob der Versand tatsächlich stattgefunden hat. Blockiert zu bleiben ist damit die einzige Option ohne Risiko eines zweiten Versands; „Ausgang unklar“ ist bewusst keine Abschlussmeldung.
