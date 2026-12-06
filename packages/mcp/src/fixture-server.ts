import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

const documents = {
  pdf: { filename: "original.pdf", mimeType: "application/pdf" },
  docx: {
    filename: "original.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
} as const;

export function createFixtureServer(version: string): McpServer {
  const server = new McpServer({ name: "kitaplus-fixture", version });

  server.registerTool(
    "kita_test_get_original",
    {
      title: "Synthetisches Testdokument abrufen",
      description: "Liefert eine künstliche PDF- oder Word-Datei vollständig im Original.",
      inputSchema: z.object({ format: z.enum(["pdf", "docx"]) }).strict(),
      outputSchema: z.object({
        filename: z.string(),
        mimeType: z.string(),
        size: z.number().int().positive(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ format }) => {
      const { filename, mimeType } = documents[format];
      const bytes = await readFile(new URL(`../fixtures/${filename}`, import.meta.url));

      return {
        structuredContent: { filename, mimeType, size: bytes.length },
        content: [{
          type: "resource",
          resource: {
            uri: `fixture://documents/${filename}`,
            mimeType,
            blob: bytes.toString("base64"),
          },
        }],
      };
    },
  );
  return server;
}
