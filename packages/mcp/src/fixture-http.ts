import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import {
  hostHeaderValidation,
  NodeStreamableHTTPServerTransport,
  originValidation,
} from "@modelcontextprotocol/node";
import { createFixtureServer } from "./fixture-server.js";

export async function serveFixtures(version: string, env: NodeJS.ProcessEnv = process.env) {
  const bindHost = env.KITAPLUS_BIND_HOST ?? "127.0.0.1";
  const port = Number(env.KITAPLUS_PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("KITAPLUS_PORT must be an integer from 0 to 65535.");
  }

  const tokenPath = env.KITAPLUS_MCP_TOKEN_FILE;
  const token = tokenPath ? (await readFile(tokenPath, "utf8")).trim() : undefined;
  if (token !== undefined && !/^[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new Error("The token file must contain at least 32 base64url characters.");
  }
  if (!token && !["127.0.0.1", "::1"].includes(bindHost)) {
    throw new Error("Binding outside loopback requires KITAPLUS_MCP_TOKEN_FILE.");
  }

  const expectedAuthorization = token ? Buffer.from(`Bearer ${token}`) : undefined;
  const extraHosts = env.KITAPLUS_MCP_HOSTS?.split(",").map((host) => host.trim()).filter(Boolean) ?? [];
  const validateHost = hostHeaderValidation(["localhost", "127.0.0.1", "[::1]", ...extraHosts]);
  // The fixture uses server-to-server HTTP and does not accept browser origins.
  const validateOrigin = originValidation([]);

  const http = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "GET" && (req.url === "/healthz" || req.url === "/readyz")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", mode: "fixture" }));
      return;
    }

    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    if (expectedAuthorization) {
      const supplied = Buffer.from(req.headers.authorization ?? "");
      if (supplied.length !== expectedAuthorization.length || !timingSafeEqual(supplied, expectedAuthorization)) {
        res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
        return;
      }
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const mcp = createFixtureServer(version);
    const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: true });
    const closeMcp = () => {
      void mcp.close().catch(() => console.error("Could not close the MCP request."));
    };
    res.once("close", closeMcp);
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });

  const listening = once(http, "listening");
  http.listen(port, bindHost);
  await listening;
  return http;
}
