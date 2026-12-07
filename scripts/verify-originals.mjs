#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const fixtureDirectory = join(root, "packages", "mcp", "fixtures");
const cliPath = join(root, "packages", "mcp", "dist", "cli.js");
const httpModulePath = join(root, "packages", "mcp", "dist", "fixture-http.js");
const tunnelLimitBytes = 10 * 1024 * 1024;

const formats = {
  pdf: {
    filename: "original.pdf",
    mimeType: "application/pdf",
    sha256: "e2dfb138b534d1d6fac9a2f85707b5e63a10a41a4da6b4abc8fe93fee4b2dd9c",
    checkValues: ["LINDENKARTE-472", "KIWI-38", "AHORN-62", "SANDUHR-905", "ABENDSEGEL-748"],
  },
  docx: {
    filename: "original.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sha256: "e96c2747ad41096c5ba8c21e92ff3e5361268077082c71946d776450fb896899",
    checkValues: ["WIESENBRIEF-481", "WALNUSS-263", "ZITRONE-614", "NEBELLICHT-327"],
  },
};

const allCheckValues = Object.values(formats).flatMap((format) => format.checkValues);

for (const required of [cliPath, httpModulePath]) {
  if (!existsSync(required)) {
    console.error(`Missing ${required}. Run "npm run build" before this check.`);
    process.exit(1);
  }
}

const { serveFixtures } = await import(pathToFileURL(httpModulePath).href);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function assertNoCheckValuesInMetadata(tools, result) {
  const toolMetadata = JSON.stringify(tools);
  const structured = JSON.stringify(result.structuredContent ?? {});
  const leaked = allCheckValues.filter((value) => toolMetadata.includes(value) || structured.includes(value));
  assert.deepEqual(leaked, [], `Check values must only be inside the files, found ${leaked.join(", ")} in metadata.`);
}

async function inspectResult(format, result, tools, sourceBytes, expectedSha256 = formats[format].sha256) {
  const expected = formats[format];
  const content = result.content?.[0];
  assert.equal(result.isError, undefined, `${format}: tool returned isError`);
  assert.equal(result.content?.length, 1, `${format}: expected exactly one content block`);
  assert.equal(content?.type, "resource", `${format}: expected a resource content block`);
  assert.equal(content.resource?.mimeType, expected.mimeType, `${format}: wrong MIME type`);
  assert.equal(content.resource?.uri, `fixture://documents/${expected.filename}`, `${format}: wrong resource URI`);
  assert.equal(typeof content.resource?.blob, "string", `${format}: expected a base64 blob`);
  assert.deepEqual(result.structuredContent, {
    filename: expected.filename,
    mimeType: expected.mimeType,
    size: sourceBytes.length,
  }, `${format}: structuredContent must stay metadata-only`);

  const decoded = Buffer.from(content.resource.blob, "base64");
  const digest = sha256(decoded);
  assert.ok(decoded.equals(sourceBytes), `${format}: decoded bytes differ from the fixture`);
  assert.equal(decoded.length, sourceBytes.length, `${format}: decoded size differs`);
  assert.equal(digest, expectedSha256, `${format}: SHA-256 differs from the fixture`);
  assert.equal(content.resource.blob.length, Math.ceil(sourceBytes.length / 3) * 4, `${format}: unexpected base64 length`);
  assertNoCheckValuesInMetadata(tools, result);

  return {
    filename: expected.filename,
    mimeType: expected.mimeType,
    fileBytes: sourceBytes.length,
    decodedBytes: decoded.length,
    sha256: digest,
    base64Chars: content.resource.blob.length,
    resourceUri: content.resource.uri,
    channel: "content[0].resource.blob",
    structuredContentBytes: jsonBytes(result.structuredContent),
    mcpResultBytes: jsonBytes(result),
    estimatedJsonRpcBytes: jsonBytes({ jsonrpc: "2.0", id: 2, result }),
    checkValuesInMetadata: 0,
  };
}

async function readFixture(format) {
  return readFile(join(fixtureDirectory, formats[format].filename));
}

async function verifyStdio(format, sourceBytes) {
  const client = new Client({ name: "kitaplus-original-verifier", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, "fixture", "stdio"],
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["kita_test_get_original"]);
    const result = await client.callTool({ name: "kita_test_get_original", arguments: { format } });
    return { transport: "stdio", ...(await inspectResult(format, result, tools, sourceBytes)) };
  } finally {
    await client.close();
  }
}

async function startHttp() {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-original-http-"));
  const token = randomBytes(32).toString("hex");
  const tokenPath = join(directory, "token");
  await writeFile(tokenPath, token, { mode: 0o600 });
  const http = await serveFixtures("0.1.0", {
    KITAPLUS_PORT: "0",
    KITAPLUS_MCP_TOKEN_FILE: tokenPath,
  });
  return {
    token,
    directory,
    endpoint: new URL(`http://127.0.0.1:${http.address().port}/mcp`),
    async close() {
      await http[Symbol.asyncDispose]();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function verifyHttpWithClient(endpoint, token, format, sourceBytes, expectedSha256) {
  const client = new Client({ name: "kitaplus-original-verifier", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "kita_test_get_original", arguments: { format } });
    return { transport: "streamable-http (SDK client)", ...(await inspectResult(format, result, tools, sourceBytes, expectedSha256)) };
  } finally {
    await client.close();
  }
}

async function postJsonRpc(endpoint, token, body) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, `HTTP ${response.status}: ${bytes.toString().slice(0, 200)}`);
  return { bytes, json: JSON.parse(bytes.toString("utf8")) };
}

async function verifyHttpEnvelope(endpoint, token, format) {
  await postJsonRpc(endpoint, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kitaplus-envelope-probe", version: "1.0.0" },
    },
  });
  const call = await postJsonRpc(endpoint, token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "kita_test_get_original", arguments: { format } },
  });
  const result = call.json.result;
  const content = result.content[0];
  const decoded = Buffer.from(content.resource.blob, "base64");
  return {
    transport: "streamable-http (raw JSON-RPC)",
    responseBytes: call.bytes.length,
    mcpResultBytes: jsonBytes(result),
    decodedBytes: decoded.length,
    sha256: sha256(decoded),
    channel: "content[0].resource.blob",
    underTunnelLimit: call.bytes.length < tunnelLimitBytes,
  };
}

function printTable(rows) {
  console.log("| Transport | Format | Datei | Bytes | SHA-256 | Antwortkanal | MCP-Antwort |");
  console.log("|---|---|---|---:|---|---|---:|");
  for (const row of rows) {
    console.log(`| ${row.transport} | ${row.format} | ${row.filename} | ${row.fileBytes} | \`${row.sha256}\` | \`${row.channel}\` | ${row.responseBytes ?? row.estimatedJsonRpcBytes} B |`);
  }
}

async function verifyStandard() {
  const report = { mode: "standard", formats: [], httpEnvelope: [] };
  const http = await startHttp();
  try {
    for (const format of Object.keys(formats)) {
      const sourceBytes = await readFixture(format);
      report.formats.push({ format, ...(await verifyStdio(format, sourceBytes)) });
      report.formats.push({ format, ...(await verifyHttpWithClient(http.endpoint, http.token, format, sourceBytes)) });
      report.httpEnvelope.push({ format, ...(await verifyHttpEnvelope(http.endpoint, http.token, format)) });
    }
  } finally {
    await http.close();
  }

  const expected = Object.fromEntries(Object.entries(formats).map(([format, value]) => [format, value.sha256]));
  for (const row of report.formats) {
    assert.equal(row.sha256, expected[row.format], `${row.transport} ${row.format}: hash mismatch`);
  }
  for (const row of report.httpEnvelope) {
    assert.equal(row.sha256, expected[row.format], `raw ${row.format}: hash mismatch`);
    assert.ok(row.responseBytes < tunnelLimitBytes, `raw ${row.format}: response exceeds the tunnel limit`);
  }
  report.allUnderTunnelLimit = report.httpEnvelope.every((row) => row.underTunnelLimit);
  return report;
}

async function makeLargePdf(targetDirectory, copies) {
  const source = join(fixtureDirectory, "original.pdf");
  const args = Array.from({ length: copies }, () => source);
  const output = join(targetDirectory, "original.pdf");
  try {
    await execFileAsync("pdfunite", [...args, output], { maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("pdfunite is required for --large. Install poppler (for example: brew install poppler).");
    }
    throw error;
  }
  return output;
}

async function verifyLarge(copies) {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "kitaplus-original-large-"));
  try {
    await cp(join(root, "packages", "mcp"), join(temporaryRoot, "mcp"), { recursive: true });
    await symlink(join(root, "node_modules"), join(temporaryRoot, "node_modules"), "dir");
    await makeLargePdf(join(temporaryRoot, "mcp", "fixtures"), copies);

    const largeHttpModule = join(temporaryRoot, "mcp", "dist", "fixture-http.js");
    const { serveFixtures: serveLargeFixtures } = await import(pathToFileURL(largeHttpModule).href);
    const directory = await mkdtemp(join(tmpdir(), "kitaplus-original-large-http-"));
    const token = randomBytes(32).toString("hex");
    const tokenPath = join(directory, "token");
    await writeFile(tokenPath, token, { mode: 0o600 });
    const http = await serveLargeFixtures("0.1.0", {
      KITAPLUS_PORT: "0",
      KITAPLUS_MCP_TOKEN_FILE: tokenPath,
    });
    const endpoint = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
    try {
      const sourceBytes = await readFile(join(temporaryRoot, "mcp", "fixtures", "original.pdf"));
      const sdk = await verifyHttpWithClient(endpoint, token, "pdf", sourceBytes, sha256(sourceBytes));
      const envelope = await verifyHttpEnvelope(endpoint, token, "pdf");
      assert.ok(envelope.responseBytes < tunnelLimitBytes, "large response exceeds the tunnel limit");
      return {
        mode: "large",
        copies,
        ...sdk,
        responseBytes: envelope.responseBytes,
        tunnelLimitBytes,
        headroomBytes: tunnelLimitBytes - envelope.responseBytes,
        underTunnelLimit: envelope.underTunnelLimit,
      };
    } finally {
      await http[Symbol.asyncDispose]();
      await rm(directory, { recursive: true, force: true });
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const large = args.includes("--large");
const copiesArgument = args.find((argument) => argument.startsWith("--copies="));
const copies = copiesArgument ? Number(copiesArgument.slice("--copies=".length)) : 350;
if (!Number.isInteger(copies) || copies < 2 || copies > 1000) {
  console.error("--copies must be an integer from 2 to 1000.");
  process.exit(1);
}

const report = large ? await verifyLarge(copies) : await verifyStandard();
if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else if (large) {
  console.log("Größeres synthetisches Original (PDF, Seitenkopien)");
  console.log("");
  console.log(`- Kopien: ${report.copies}`);
  console.log(`- Datei: ${report.filename}`);
  console.log(`- Dateigröße: ${report.fileBytes} B`);
  console.log(`- SHA-256: \`${report.sha256}\``);
  console.log(`- Antwortkanal: \`${report.channel}\``);
  console.log(`- Base64: ${report.base64Chars} Zeichen`);
  console.log(`- MCP-Antwort: ${report.responseBytes} B von ${report.tunnelLimitBytes} B`);
  console.log(`- Reserve: ${report.headroomBytes} B`);
  console.log(`- Unter dem Tunnel-Limit: ${report.underTunnelLimit ? "ja" : "nein"}`);
} else {
  console.log("Lokaler Nachweis: unveränderte PDF- und DOCX-Originale über MCP");
  console.log("");
  printTable(report.formats);
  console.log("");
  console.log("| Format | Exakte HTTP-Antwort | Unter 10 MiB |");
  console.log("|---|---:|---|");
  for (const row of report.httpEnvelope) {
    console.log(`| ${row.format} | ${row.responseBytes} B | ${row.underTunnelLimit ? "ja" : "nein"} |`);
  }
  console.log("");
  console.log("Alle Hashes, Größen, MIME-Typen und der Ressourcenkanal stimmen. Prüfwerte stehen nur in den Dateien.");
}
