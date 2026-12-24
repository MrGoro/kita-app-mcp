# npm-Veröffentlichung

Der Workflow [Release npm packages](../.github/workflows/release.yml) veröffentlicht `kitaplus-client` und anschließend `kitaplus-mcp`, wenn in einem öffentlichen Repository ein stabiler GitHub-Release veröffentlicht wird. Der Release-Tag `vX.Y.Z`, die Versionen im Root- und in den beiden Paketmanifesten sowie die Abhängigkeit von `kitaplus-mcp` auf `kitaplus-client` müssen zusammenpassen. Aktualisiere auch das Lockfile und warte auf einen erfolgreichen CI-Push-Lauf für den Release-Commit auf `main`.

Der Workflow installiert die erzeugten Tarballs in einem separaten Verzeichnis und prüft das installierte CLI und die Dateiübergabe über stdio und HTTP. Ein manueller Start baut und prüft nur die Tarballs und stellt sie im Artefakt `tested-npm-packages` bereit. [Docker-Images](docker-betrieb.md#vorgefertigtes-container-image-nutzen) werden vom Workflow [Release Docker image](../.github/workflows/release-image.yml) veröffentlicht.

## Erste npm-Veröffentlichung

Der GitHub-Release `v0.1.0` enthält den Quellcode und das Docker-Image. Wähle für den ersten npm-Release einen neuen Release-Commit mit den veröffentlichbaren Paketmanifesten und einer neuen Versionsnummer.

1. Starte **Release npm packages** manuell am vorgesehenen Commit auf `main` und lade die geprüften Tarballs aus `tested-npm-packages` herunter.
2. Veröffentliche mit deinem npm-Konto und 2FA zuerst `kitaplus-client` und dann `kitaplus-mcp`. Führe für beide Tarballs `npm publish ./<tarball>.tgz --access public --ignore-scripts` aus.
3. Veröffentliche den stabilen GitHub-Release für denselben Commit. Der Workflow vergleicht bei bereits vorhandenen npm-Versionen die Tarball-Integrität mit den geprüften Dateien.
4. Richte vor dem ersten automatisierten npm-Release auf beiden Paketen GitHub Actions als Trusted Publisher ein. Verwende den Owner `MrGoro`, das Repository `kita-app-mcp` und die Workflow-Datei `release.yml`. Erlaube `npm publish` und **Allow npm dist-tag**. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

## Weitere Releases und Wiederholungen

Für neue Versionen publiziert der Workflow mit dem npm-Dist-Tag `release`. Wenn beide Tarball-Integritäten stimmen und GitHub diesen Release als aktuell führt, setzt er für beide Pakete den npm-Tag `latest`. Nach einem korrigierbaren Fehler kannst du den GitHub-Release-Lauf erneut starten. Bei abweichender Integrität bricht der Workflow ab, damit eine bereits veröffentlichte Version überprüft werden kann.
