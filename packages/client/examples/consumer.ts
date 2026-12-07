/**
 * A small external TypeScript consumer of the built `kitaplus-client` package.
 *
 * This file is type-checked with `npm run check:consumer` from `packages/client`.
 * It deliberately imports only the package root, exactly like an application would.
 */
import {
  FileSessionStore,
  KitaPlusClient,
  KitaPlusError,
  ReauthRequiredError,
  type AttachmentRef,
  type BoardPost,
  type CalendarMonthResult,
  type CollectionResult,
  type DownloadedAttachment,
  type InboxItem,
  type LoginResult,
  type PageResult,
} from "kitaplus-client";

/** Read one calendar month from a session the caller already manages. */
export async function readMonth(
  sessionPath: string,
  year: number,
  month: number,
): Promise<CalendarMonthResult> {
  const client = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath),
    locale: "de",
  });

  try {
    return await client.getCalendarMonth(year, month);
  } catch (error) {
    if (error instanceof ReauthRequiredError) {
      // The caller asks the parent for the password and starts a fresh login.
      throw new Error(`Please log in again (${error.reason}).`, { cause: error });
    }
    throw error;
  }
}

/** Log in once and give the caller the second-factor challenge if KitaPlus asks for one. */
export async function beginLogin(username: string, password: string): Promise<LoginResult> {
  const client = new KitaPlusClient({
    sessionStore: new FileSessionStore("./private/kitaplus-session.json"),
  });
  return client.login({ username, password, rememberMe: true });
}

/** The first attachment of a visible board post, if one is advertised. */
export function firstBoardAttachment(page: PageResult<BoardPost>): AttachmentRef | undefined {
  return page.items[0]?.attachments[0];
}

/** Download the original bytes only after the caller resolved a visible attachment reference. */
export async function downloadBoardFile(
  client: KitaPlusClient,
  attachment: AttachmentRef,
): Promise<DownloadedAttachment> {
  return client.downloadAttachment("board", attachment.id, { maxBytes: 10 * 1024 * 1024 });
}

/** Collect the inbox page and expose the raw pagination information unchanged. */
export async function readInbox(client: KitaPlusClient): Promise<CollectionResult<InboxItem>> {
  return client.getInboxMessages({ maxPages: 10 });
}

/** A stable, redacted error code for logs. Never print `error.message` from a live system. */
export function errorCode(error: unknown): string {
  return error instanceof KitaPlusError ? error.code : "unexpected";
}
