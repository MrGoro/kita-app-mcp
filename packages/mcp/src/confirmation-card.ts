/** Self-contained MCP Apps resource. No external scripts or network requests. */
export function renderConfirmationCard(decisionTool: string, metaKey: string): string {
  return `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>KitaPlus-Freigabe</title>
  <style>
    :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
    body { margin: 0; color: CanvasText; background: Canvas; }
    main { padding: 1rem; }
    h1 { font-size: 1.15rem; margin: 0 0 .4rem; }
    p { margin: 0 0 .8rem; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    #message, #status { white-space: pre-wrap; overflow-wrap: anywhere; }
    button { font: inherit; border: 1px solid GrayText; border-radius: .55rem; padding: .5rem .85rem; touch-action: manipulation; }
    button[data-decision="confirm"]:enabled { background: CanvasText; color: Canvas; border-color: CanvasText; }
    #status { margin: .7rem 0 0; }
  </style>
</head>
<body>
  <main>
    <h1>KitaPlus-Auftrag freigeben</h1>
    <p id="message"></p>
    <div class="actions">
      <button type="button" data-decision="confirm" disabled>Verbindlich bestätigen</button>
      <button type="button" data-decision="decline" disabled>Ablehnen</button>
    </div>
    <p id="status" role="status">Vorschau wird geladen …</p>
  </main>
  <script>
    const buttons = [...document.querySelectorAll("button[data-decision]")];
    const status = document.getElementById("status");
    const decisionTool = ${JSON.stringify(decisionTool)};
    const metaKey = ${JSON.stringify(metaKey)};
    const post = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
    const setEnabled = (enabled) => buttons.forEach((button) => { button.disabled = !enabled; });
    let token;
    let loaded = false;
    let connected = false;
    let deciding = false;
    let decisionTimeout;
    const previewTimeout = setTimeout(() => {
      status.textContent = "Die Vorschau konnte nicht geladen werden.";
    }, 12000);

    function resize() {
      if (connected) {
        post({
          method: "ui/notifications/size-changed",
          params: { width: document.documentElement.clientWidth, height: document.body.offsetHeight }
        });
      }
    }

    window.addEventListener("message", ({ source, data }) => {
      if (source !== window.parent || data?.jsonrpc !== "2.0") return;
      if (data.id === 1 && !data.method) {
        if (connected) return;
        if (!data.result || data.error) {
          clearTimeout(previewTimeout);
          status.textContent = "Die Freigabekarte konnte nicht geöffnet werden.";
          return;
        }
        connected = true;
        post({ method: "ui/notifications/initialized" });
        resize();
      } else if (data.method === "ui/notifications/tool-result" && connected && !loaded) {
        const card = data.params?._meta?.[metaKey];
        clearTimeout(previewTimeout);
        loaded = true;
        if (card?.status !== "awaiting-confirmation" || typeof card.message !== "string") {
          status.textContent = "Für diesen Auftrag ist keine Freigabe verfügbar.";
          return;
        }
        document.getElementById("message").textContent = card.message;
        if (typeof card.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(card.token)) {
          status.textContent = "Die Freigabe ist nicht verfügbar. Öffne eine neue Freigabekarte.";
          return;
        }
        token = card.token;
        status.textContent = "Prüfe die Angaben vor der Freigabe.";
        setEnabled(true);
      } else if (data.id === 2 && !data.method && deciding) {
        deciding = false;
        clearTimeout(decisionTimeout);
        const summary = data.result?.structuredContent?.summary;
        status.textContent = typeof summary === "string" && summary
          ? summary : "Kein eindeutiges Ergebnis. Prüfe den Stand in KitaPlus.";
      } else if (data.method === "ui/resource-teardown") {
        connected = false;
        token = undefined;
        setEnabled(false);
        clearTimeout(previewTimeout);
        clearTimeout(decisionTimeout);
        if (data.id !== undefined) post({ id: data.id, result: {} });
      }
    });

    for (const button of buttons) {
      button.addEventListener("click", (event) => {
        if (!event.isTrusted || !connected || !token) return;
        const args = { token, decision: button.dataset.decision };
        token = undefined;
        deciding = true;
        setEnabled(false);
        status.textContent = "Die Entscheidung wird übermittelt …";
        decisionTimeout = setTimeout(() => {
          status.textContent = "Die Entscheidung wurde noch nicht bestätigt. Prüfe den Stand in KitaPlus.";
        }, 12000);
        post({ id: 2, method: "tools/call", params: { name: decisionTool, arguments: args } });
      });
    }

    new ResizeObserver(resize).observe(document.body);
    post({
      id: 1,
      method: "ui/initialize",
      params: {
        protocolVersion: "2026-01-26",
        appInfo: { name: "KitaPlus-Freigabe", version: "2.0.0" },
        appCapabilities: { availableDisplayModes: ["inline"] }
      }
    });
  </script>
</body>
</html>`;
}
