/** Self-contained MCP Apps resource. No external scripts or network requests. */
export function renderConfirmationCard(decisionTool: string, metaKey: string): string {
  return `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>KitaPlus Bestellkartenprobe</title>
  <style>
    :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
    body { margin: 0; color: CanvasText; background: Canvas; }
    main { padding: 1rem; }
    h1 { font-size: 1.15rem; margin: 0 0 .4rem; }
    p { margin: 0 0 .8rem; }
    dl { display: grid; grid-template-columns: max-content 1fr; gap: .3rem .9rem; margin: 0 0 1rem; }
    dt { font-weight: 600; }
    dd { margin: 0; }
    [hidden] { display: none; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    button { font: inherit; border: 1px solid GrayText; border-radius: .55rem; padding: .5rem .85rem; touch-action: manipulation; }
    button[data-decision="confirm"]:enabled { background: CanvasText; color: Canvas; border-color: CanvasText; }
    #status { margin: .7rem 0 0; }
  </style>
</head>
<body>
  <main>
    <h1>Bestellfreigabe testen</h1>
    <p>Fiktive Mittagessen-Bestellung</p>
    <dl id="preview" hidden>
      <dt>Kind</dt><dd id="child"></dd>
      <dt>Datum</dt><dd id="date"></dd>
      <dt>Mahlzeit</dt><dd id="meal"></dd>
      <dt>Preis</dt><dd id="price"></dd>
    </dl>
    <div class="actions">
      <button type="button" data-decision="confirm" disabled>Test bestätigen</button>
      <button type="button" data-decision="decline" disabled>Ablehnen</button>
    </div>
    <p id="status" role="status">Die Testvorschau wird geladen …</p>
  </main>
  <script>
    const buttons = [...document.querySelectorAll("button[data-decision]")];
    const status = document.getElementById("status");
    const fields = ["child", "date", "meal", "price"];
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
      status.textContent = "Der Chat-Client hat keine Testvorschau geliefert.";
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
          status.textContent = "Der Chat-Client konnte die Testkarte nicht verbinden.";
          return;
        }
        connected = true;
        post({ method: "ui/notifications/initialized" });
        resize();
      } else if (data.method === "ui/notifications/tool-result" && connected && !loaded) {
        const output = data.params?.structuredContent;
        const preview = output?.preview;
        clearTimeout(previewTimeout);
        loaded = true;
        if (output?.simulation !== true || !preview || !fields.every((field) => typeof preview[field] === "string")) {
          status.textContent = "Die fiktive Bestellvorschau ist unvollständig.";
          return;
        }
        for (const field of fields) document.getElementById(field).textContent = preview[field];
        document.getElementById("preview").hidden = false;
        const receivedToken = data.params?._meta?.[metaKey]?.token;
        if (typeof receivedToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(receivedToken)) {
          status.textContent = "Der Chat-Client hat diese Karte ohne Freigabedaten geöffnet.";
          return;
        }
        token = receivedToken;
        status.textContent = "Wähle deine Testentscheidung.";
        setEnabled(true);
      } else if (data.id === 2 && !data.method && deciding) {
        deciding = false;
        clearTimeout(decisionTimeout);
        const outcome = data.result?.structuredContent?.status;
        if (!data.error && !data.result?.isError && outcome === "simulated-confirmed") {
          status.textContent = "Test bestätigt.";
        } else if (!data.error && !data.result?.isError && outcome === "decline") {
          status.textContent = "Test abgelehnt.";
        } else {
          status.textContent = "Die Testentscheidung konnte nicht verarbeitet werden.";
        }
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
        status.textContent = "Die Testentscheidung wird übermittelt …";
        decisionTimeout = setTimeout(() => {
          status.textContent = "Der Chat-Client hat die Entscheidung noch nicht quittiert.";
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
        appInfo: { name: "KitaPlus Bestellkartenprobe", version: "1.0.0" },
        appCapabilities: { availableDisplayModes: ["inline"] }
      }
    });
  </script>
</body>
</html>`;
}
