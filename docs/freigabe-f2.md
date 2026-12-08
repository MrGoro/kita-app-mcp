# Lokale Freigabegrenze (F2)

Umgesetzt ist nur die lokale Freigabegrenze für spätere KitaPlus-Schreibvorgänge — noch kein Schreibwerkzeug. `packages/mcp/src/approvals.ts` (Auftragsbuch) und der CLI-Befehl `kitaplus-mcp approve --ref REF` bilden sie ab. MCP-Werkzeuge und HTTP-Endpunkte bleiben unverändert: Weder eine Auftragsreferenz, noch ein Modell-Boolean, noch ein Token in HTTP- oder Tool-Signatur gibt eine Freigabe.

## Vertrauensmodell

Freigeben kann nur eine vertrauenswürdige Person auf dem Host oder in der Docker-Konsole mit Dateizugriff auf den privaten Zustandsordner. Der CLI-Befehl verlangt ein echtes Terminal; ein TTY erzwingt nur den interaktiven Ablauf und belegt keine echte Person, wenn ein Agent dieselbe Host-Identität kontrolliert und selbst ein PTY starten kann. Die Bestätigung über den nativen ChatGPT-Freigabepfad ist **nicht verifiziert** und bleibt offen.

## Auftragsbuch

Node SQLite (`approvals.sqlite`) im privaten Zustandsordner, erzeugt nur bei ausdrücklicher Öffnung; die lesenden Dienste öffnen es nie. Zustände: `proposed → approved|denied` (eine menschliche Entscheidung, endgültig) `→ submitting` (einmaliger Claim) `→ confirmed|rejected|uncertain`.

- `prepare` bindet Konto, Kind, Vorgangsart, exakte normalisierte Wirkung und Ablauf zeitlich unveränderlich; reine Vorbereitungsaufrufe erzeugen keine Sperren.
- `claim` läuft in einer synchronen `BEGIN IMMEDIATE`-Transaktion über Prozesse hinweg: nur ein Anrufer gewinnt. Abgelaufene, nicht freigegebene, fremdkontige und veraltete Aufträge (Sachlage-Hash weicht ab) werden abgelehnt, und überlappende `submitting`- oder unklare Aufträge für dasselbe Kind blockieren — Abwesenheit und Essensbuchung für denselben Tag schließen sich aus. Ein `submitting`-Auftrag beantwortet Wiederholungen konservativ als „in Arbeit“; ein Prozess, der während des Claims stirbt, erzeugt keinen zweiten Versand. Das Buch wiederholt nie automatisch.
- `finalize` schließt mit bestätigt, abgelehnt oder unklar ab; unklare Zeilen bleiben erhalten und blockieren überlappende Aufträge, bis sie nachweislich geklärt werden.
- Die zukünftige Operation liest nach dem Claim frisch ein und baut Payloads aus aktuellen Lesedaten neu auf; Zugangsdaten, PIN, Refresh-Tokens und generierte Upstream-POST-Payloads werden nie gespeichert.