import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { serveFixtures } from "../dist/fixture-http.js";

const fixtures = {
  pdf: {
    mimeType: "application/pdf",
    sha256: "e2dfb138b534d1d6fac9a2f85707b5e63a10a41a4da6b4abc8fe93fee4b2dd9c",
    checkValues: ["LINDENKARTE-472", "KIWI-38", "AHORN-62", "SANDUHR-905", "ABENDSEGEL-748"],
  },
  docx: {
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sha256: "e96c2747ad41096c5ba8c21e92ff3e5361268077082c71946d776450fb896899",
    checkValues: ["WIESENBRIEF-481", "WALNUSS-263", "ZITRONE-614", "NEBELLICHT-327"],
  },
};

async function assertOriginalDocuments(t, transport) {
  const client = new Client({ name: "fixture-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["kita_test_get_original"]);
  const toolMetadata = JSON.stringify(tools);
  const allCheckValues = Object.values(fixtures).flatMap(({ checkValues }) => checkValues);
  assert.ok(allCheckValues.every((value) => !toolMetadata.includes(value)), "Tool metadata leaks a document check value.");

  for (const [format, { mimeType, sha256, checkValues }] of Object.entries(fixtures)) {
    const result = await client.callTool({ name: "kita_test_get_original", arguments: { format } });
    const call = result.content[0];
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(call.type, "resource");
    const bytes = Buffer.from(call.resource.blob, "base64");
    const filename = `original.${format}`;
    assert.deepEqual(result.structuredContent, { filename, mimeType, size: bytes.length });
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ["filename", "mimeType", "size"]);
    assert.ok(checkValues.every((value) => !JSON.stringify(result.structuredContent).includes(value)));
    assert.equal(call.resource.uri, `fixture://documents/${filename}`);
    assert.equal(call.resource.mimeType, mimeType);
    assert.equal(call.resource.blob.length, Math.ceil(bytes.length / 3) * 4);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 10 * 1024 * 1024, "Response exceeds the tunnel limit.");
  }
}

function expectStatus(endpoint, status, headers) {
  return new Promise((resolve, reject) => {
    const req = request(endpoint, { method: "POST", headers }, (res) => {
      res.resume();
      res.once("end", () => {
        try {
          assert.equal(res.statusCode, status);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once("error", reject);
    req.end();
  });
}

test("stdio returns byte-identical PDFs and DOCX files", { timeout: 10_000 }, async (t) => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  await assertOriginalDocuments(t, new StdioClientTransport({
    command: process.execPath,
    args: [cli, "fixture", "stdio"],
  }));
});

test("HTTP protects the fixture endpoint and returns byte-identical files", { timeout: 10_000 }, async (t) => {
  let endpoint;
  let token;
  if (process.env.KITAPLUS_FIXTURE_URL) {
    endpoint = new URL(process.env.KITAPLUS_FIXTURE_URL);
    token = (await readFile(process.env.KITAPLUS_MCP_TOKEN_FILE, "utf8")).trim();
  } else {
    const directory = await mkdtemp(join(tmpdir(), "kitaplus-fixture-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const tokenPath = join(directory, "token");
    token = randomBytes(32).toString("hex");
    await writeFile(tokenPath, token, { mode: 0o600 });
    const http = await serveFixtures("0.1.0", {
      KITAPLUS_PORT: "0",
      KITAPLUS_MCP_TOKEN_FILE: tokenPath,
    });
    t.after(() => http[Symbol.asyncDispose]());
    endpoint = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
  }

  const authorization = `Bearer ${token}`;
  const health = await fetch(new URL("/healthz", endpoint));
  assert.deepEqual(await health.json(), { status: "ok", mode: "fixture" });
  await expectStatus(endpoint, 401);
  await expectStatus(endpoint, 401, { authorization: `Bearer ${"0".repeat(64)}` });
  await expectStatus(endpoint, 403, { authorization, host: "invalid.example" });
  await expectStatus(endpoint, 403, { authorization, origin: "https://invalid.example" });
  await assertOriginalDocuments(t, new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization } },
  }));
});

test("HTTP cannot bind publicly without a service token", async () => {
  await assert.rejects(serveFixtures("0.1.0", { KITAPLUS_BIND_HOST: "0.0.0.0" }), /requires KITAPLUS_MCP_TOKEN_FILE/);
});
