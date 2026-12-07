import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AttachmentInvalidError,
  AttachmentTooLargeError,
  AttachmentUnavailableError,
  FetchTransport,
  KitaPlusClient,
  MemorySessionStore,
} from "kitaplus-client";
import {
  FakeTransport,
  NOW,
  jsonResponse,
  makeSession,
  queryOf,
  sendBytes,
  sha256,
  startServer,
} from "../test-support/upstream.mjs";

const BOARD_BYTES = Buffer.from([0, 1, 2, 3, 4, 5, 250, 251, 252, 253, 254, 255]);
const INBOX_BYTES = Buffer.from("Elternbrief mit Umlauten: äöüß\n", "utf8");

function clientWith(handler, options = {}) {
  const transport = new FakeTransport(handler);
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    ...options,
  });
  return { client, transport };
}

function attachmentBody(bytes, filename, type) {
  return {
    success: true,
    data: Buffer.from(bytes).toString("base64"),
    filename,
    type,
  };
}

test("a board attachment is returned byte-exact with its name, type and SHA-256", async () => {
  const { client, transport } = clientWith((request) => {
    assert.equal(request.method, "GET");
    const url = new URL(request.url);
    assert.equal(url.pathname, "/orga_nachrichten/get_file");
    assert.equal(queryOf(request).orgAnhangId, "42");
    assert.equal(request.headers.authorization, `Bearer ${makeSession().tokens.accessToken}`);
    return jsonResponse(attachmentBody(BOARD_BYTES, "Elternbrief 2026.pdf", "application/pdf"));
  });

  const download = await client.downloadAttachment("board", 42);
  assert.equal(download.source, "board");
  assert.equal(download.attachmentId, 42);
  assert.equal(download.filename, "Elternbrief 2026.pdf");
  assert.equal(download.mimeType, "application/pdf");
  assert.equal(download.size, BOARD_BYTES.byteLength);
  assert.deepEqual(Buffer.from(download.bytes), BOARD_BYTES);
  assert.equal(download.sha256, sha256(BOARD_BYTES));
  assert.equal(download.sourceInfo.endpoint, "/orga_nachrichten/get_file");
  assert.equal(download.sourceInfo.query.orgAnhangId, 42);
  assert.equal(transport.requests.length, 1);
});

test("an inbox attachment uses the other endpoint and preserves a UTF-8 filename", async () => {
  const { client } = clientWith((request) => {
    const url = new URL(request.url);
    assert.equal(url.pathname, "/nachrichten/get_file");
    assert.equal(queryOf(request).anhangId, "7");
    return jsonResponse(attachmentBody(INBOX_BYTES, "Foto äöü.jpg", "image/jpeg"));
  });

  const download = await client.downloadAttachment("inbox", 7);
  assert.equal(download.source, "inbox");
  assert.equal(download.filename, "Foto äöü.jpg");
  assert.equal(download.mimeType, "image/jpeg");
  assert.deepEqual(Buffer.from(download.bytes), INBOX_BYTES);
  const expected = (await import("node:crypto")).createHash("sha256").update(INBOX_BYTES).digest("hex");
  assert.equal(download.sha256, expected);
});

test("a missing file is a typed unavailable error, not partial bytes", async () => {
  for (const body of [
    { success: false, message: "not found" },
    { success: true, data: null, filename: "x", type: "text/plain" },
    { success: true, data: "", filename: "x", type: "text/plain" },
  ]) {
    const { client } = clientWith(() => jsonResponse(body));
    await assert.rejects(
      client.downloadAttachment("board", 42),
      (error) => error instanceof AttachmentUnavailableError && error.attachmentId === 42,
    );
  }
});

test("invalid Base64, missing filename and missing MIME type are typed invalid errors", async () => {
  const invalidBodies = [
    { success: true, data: "@@@", filename: "x.pdf", type: "application/pdf" },
    { success: true, data: "abc", filename: "x.pdf", type: "application/pdf" },
    { success: true, data: "AAAA=", filename: "x.pdf", type: "application/pdf" },
    { success: true, data: "   ", filename: "x.pdf", type: "application/pdf" },
    { success: true, data: "AAAA", filename: "", type: "application/pdf" },
    { success: true, data: "AAAA", filename: "x.pdf", type: "" },
  ];
  for (const body of invalidBodies) {
    const { client } = clientWith(() => jsonResponse(body));
    await assert.rejects(
      client.downloadAttachment("inbox", 7),
      (error) => error instanceof AttachmentInvalidError && error.attachmentId === 7,
    );
  }
});

test("the size limit is enforced before any bytes are handed out", async () => {
  const bytes = Buffer.alloc(10, 0x42);
  const { client } = clientWith(() =>
    jsonResponse(attachmentBody(bytes, "ten.bin", "application/octet-stream")),
  );

  const exact = await client.downloadAttachment("board", 1, { maxBytes: 10 });
  assert.equal(exact.size, 10);

  await assert.rejects(
    client.downloadAttachment("board", 1, { maxBytes: 9 }),
    (error) =>
      error instanceof AttachmentTooLargeError &&
      error.limitBytes === 9 &&
      error.attachmentId === 1,
  );
});

test("the client-level attachment limit is applied when no per-call limit is given", async () => {
  const { client } = clientWith(
    () => jsonResponse(attachmentBody(Buffer.alloc(20), "twenty.bin", "application/octet-stream")),
    { maxAttachmentBytes: 10 },
  );
  await assert.rejects(
    client.downloadAttachment("inbox", 1),
    (error) => error instanceof AttachmentTooLargeError && error.limitBytes === 10,
  );
});

test("an oversized upstream response becomes a typed attachment-too-large error", async () => {
  const server = await startServer((request, response) => {
    const body = JSON.stringify(attachmentBody(Buffer.alloc(50_000, 1), "big.bin", "application/octet-stream"));
    sendBytes(response, Buffer.from(body));
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: server.baseUrl,
      transport: new FetchTransport(),
      sessionStore: new MemorySessionStore(makeSession()),
      maxAttachmentBytes: 8,
      requestTimeoutMs: 2_000,
      retries: { maxRetries: 0 },
      now: () => NOW,
    });
    await assert.rejects(
      client.downloadAttachment("board", 1),
      (error) => error instanceof AttachmentTooLargeError && error.limitBytes === 8,
    );
  } finally {
    await server.close();
  }
});
