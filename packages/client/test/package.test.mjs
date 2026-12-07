import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FileSessionStore,
  KITAPLUS_API_ORIGIN,
  KitaPlusClient,
  MemorySessionStore,
  ReauthRequiredError,
  SessionStoreError,
  TransportError,
} from "kitaplus-client";

test("the built package exposes the parent app backend origin", () => {
  assert.equal(KITAPLUS_API_ORIGIN, "https://eappbroker.kitaplus.de");
});

test("the built package exposes the documented runtime surface", () => {
  assert.equal(typeof KitaPlusClient, "function");
  assert.equal(typeof FileSessionStore, "function");
  assert.equal(typeof MemorySessionStore, "function");
  assert.equal(typeof ReauthRequiredError, "function");
  assert.equal(typeof SessionStoreError, "function");
  assert.equal(typeof TransportError, "function");

  for (const method of [
    "login",
    "completeTwoFactor",
    "getSessionInfo",
    "clearSession",
    "getCalendarPage",
    "getCalendarMonth",
    "getBoardPage",
    "getBoardPosts",
    "getInboxPage",
    "getInboxMessages",
    "getFacilitiesAndChildren",
    "getAccountId",
    "downloadAttachment",
  ]) {
    assert.equal(typeof KitaPlusClient.prototype[method], "function", `missing ${method}`);
  }
});

test("an external TypeScript consumer type-checks against the built declarations", { timeout: 30_000 }, async () => {
  const tscName = process.platform === "win32" ? "tsc.cmd" : "tsc";
  const tsc = fileURLToPath(new URL(`../../../node_modules/.bin/${tscName}`, import.meta.url));
  const config = fileURLToPath(new URL("../examples/tsconfig.json", import.meta.url));

  const result = await new Promise((resolve, reject) => {
    const child = spawn(tsc, ["-p", config], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });

  assert.equal(result.code, 0, result.output);
});
