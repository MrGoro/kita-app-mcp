// Production endpoint smoke against a started container. The container smoke
// run points KITAPLUS_PRODUCTION_URL at the published loopback port of the
// image default entrypoint (`serve http`); the plain suite skips this test
// because the same endpoint is covered in-process by production-runtime.test.mjs.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const endpoint = process.env.KITAPLUS_PRODUCTION_URL ? new URL(process.env.KITAPLUS_PRODUCTION_URL) : null;

/** The reviewed default catalog: exactly the six read tools, no opt-in writes. */
const READ_TOOLS = [
  "kita_find_messages",
  "kita_get_attachment",
  "kita_get_meal_balance",
  "kita_get_message",
  "kita_list_events",
  "kita_list_meal_bookings",
];

async function post(token, body) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

test(
  "the started production endpoint protects /mcp and serves the six read tools by default",
  { skip: endpoint ? false : "set KITAPLUS_PRODUCTION_URL from the container smoke run" },
  async () => {
    const token = (await readFile(process.env.KITAPLUS_MCP_TOKEN_FILE, "utf8")).trim();

    // Health answers without the token and reports the production mode.
    const health = await fetch(new URL("/healthz", endpoint));
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", mode: "production" });

    // Every /mcp request needs the exact bearer token, loopback included.
    const missing = await post(undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    const wrong = await post("0".repeat(64), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(wrong.status, 401);

    // With the token the endpoint serves exactly the six read tools; neither
    // the opt-in write tools nor the fixture tool appear in the default catalog.
    const list = await post(token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(list.status, 200);
    const names = list.body.result.tools.map((tool) => tool.name);
    assert.equal(names.length, READ_TOOLS.length);
    assert.deepEqual(names.slice().sort(), READ_TOOLS);
  },
);