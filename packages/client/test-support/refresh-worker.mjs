import { FileSessionStore, KitaPlusClient } from "kitaplus-client";

const baseUrl = process.env.KITAPLUS_TEST_BASE_URL;
const sessionPath = process.env.KITAPLUS_TEST_SESSION_PATH;
if (!baseUrl || !sessionPath) {
  process.stderr.write("missing test environment");
  process.exit(2);
}

if (process.env.KITAPLUS_TEST_READY === "1") {
  process.stdout.write("ready\n");
}

const client = new KitaPlusClient({
  baseUrl,
  sessionStore: new FileSessionStore(sessionPath),
  requestTimeoutMs: 10_000,
  retries: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
});

try {
  const account = await client.getAccountId();
  process.stdout.write(JSON.stringify({ id: account.id }));
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(String(error && error.code ? error.code : "unexpected"));
  process.exitCode = 1;
}
