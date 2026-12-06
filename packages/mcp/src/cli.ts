#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { readFileSync } from "node:fs";
import { serveFixtures } from "./fixture-http.js";
import { createFixtureServer } from "./fixture-server.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const usage = "Usage: kitaplus-mcp fixture <serve|stdio>";

try {
  const [mode, transport, ...extra] = process.argv.slice(2);
  if (mode === "--help" && transport === undefined) {
    console.log(usage);
  } else if (mode === "fixture" && transport === "serve" && extra.length === 0) {
    const http = await serveFixtures(version);
    const address = http.address();
    console.error(`Fixture server listening on ${JSON.stringify(address)}.`);
    process.once("SIGTERM", () => http.close());
    process.once("SIGINT", () => http.close());
  } else if (mode === "fixture" && transport === "stdio" && extra.length === 0) {
    await createFixtureServer(version).connect(new StdioServerTransport());
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "The fixture server could not start.");
  process.exitCode = 1;
}
