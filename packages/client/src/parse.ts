import { UnexpectedResponseError } from "./errors.js";
import type {
  AttachmentRef,
  BoardPost,
  CalendarEntry,
  ChildSummary,
  FacilitiesAndChildren,
  FacilitySummary,
  InboxItem,
  InboxMessage,
  NamedGroup,
  ParentAccountSummary,
} from "./types.js";

export interface ParseContext {
  endpoint: string;
  status: number;
}

export interface ParsedList<T> {
  items: T[];
  total: number | null;
}

export function parseCalendarList(body: Record<string, unknown>, context: ParseContext): ParsedList<CalendarEntry> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseCalendarEntry(value, context, `data[${index}]`)),
    total: optionalTotal(body.total, context),
  };
}

export function parseBoardList(body: Record<string, unknown>, context: ParseContext): ParsedList<BoardPost> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseBoardPost(value, context, `data[${index}]`)),
    total: optionalTotal(body.total, context),
  };
}

export function parseInboxList(body: Record<string, unknown>, context: ParseContext): ParsedList<InboxItem> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseInboxItem(value, context, `data[${index}]`, 0)),
    total: optionalTotal(body.total, context),
  };
}

export function parseAccount(
  body: Record<string, unknown>,
  context: ParseContext,
): { id: number; raw: Record<string, unknown> } {
  const data = requiredRecord(body.data, context, "data");
  const id = requiredNumber(data.id, context, "data.id");
  return { id, raw: data };
}

export function parseFacilitiesAndChildren(
  body: Record<string, unknown>,
  context: ParseContext,
): Omit<FacilitiesAndChildren, "source"> {
  const childrenRaw = requiredArray(body.kinder, context, "kinder");
  const groups = parseNamedGroups(body.gruppen, context, "gruppen");
  const projectGroups = parseNamedGroups(body.projektgruppen, context, "projektgruppen");
  const facilities = new Map<number, FacilitySummary>();
  const parentAccounts = new Map<string, ParentAccountSummary>();
  const children: ChildSummary[] = [];

  childrenRaw.forEach((value, index) => {
    const path = `kinder[${index}]`;
    const child = requiredRecord(value, context, path);
    const id = requiredNumber(child.id, context, `${path}.id`);
    const parent = optionalRecord(child.elternkonto);
    const facility = parent ? optionalRecord(parent.einrichtung) : undefined;
    const facilityId =
      optionalNumber(child.einrichtungId, context, `${path}.einrichtungId`) ??
      (facility ? optionalNumber(facility.id, context, `${path}.elternkonto.einrichtung.id`) : null);
    const parentAccountId = parent ? optionalNumber(parent.id, context, `${path}.elternkonto.id`) : null;
    const facilitySummary = facility ? parseFacility(facility, context, `${path}.elternkonto.einrichtung`) : null;

    if (facilitySummary) facilities.set(facilitySummary.id, facilitySummary);
    if (parent) {
      const key = `${parentAccountId ?? "null"}:${facilityId ?? "null"}`;
      if (!parentAccounts.has(key)) {
        parentAccounts.set(key, { id: parentAccountId, facilityId, raw: parent });
      }
    }

    children.push({
      id,
      facilityId,
      parentAccountId,
      firstName: optionalString(child.vorname, context, `${path}.vorname`),
      vppActive: optionalBoolean(child.istVppAktiv, context, `${path}.istVppAktiv`),
      groupNames: groupNames(child.kindToGruppes, "gruppe", context, `${path}.kindToGruppes`),
      projectGroupNames: groupNames(
        child.kindToProjektgruppen,
        "projektgruppe",
        context,
        `${path}.kindToProjektgruppen`,
      ),
      facility: facilitySummary,
      raw: child,
    });
  });

  return {
    children,
    facilities: [...facilities.values()],
    parentAccounts: [...parentAccounts.values()],
    groups,
    projectGroups,
  };
}

export function parseAttachmentList(
  value: unknown,
  context: ParseContext,
  path: string,
): AttachmentRef[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  return list.map((item, index) => parseAttachment(item, context, `${path}[${index}]`));
}

function parseCalendarEntry(value: unknown, context: ParseContext, path: string): CalendarEntry {
  const entry = requiredRecord(value, context, path);
  return {
    id: requiredNumber(entry.id, context, `${path}.id`),
    facilityId: optionalNumber(entry.einrichtungId, context, `${path}.einrichtungId`),
    name: optionalString(entry.name, context, `${path}.name`),
    startsAt: optionalString(entry.startdatum, context, `${path}.startdatum`),
    endsAt: optionalString(entry.enddatum, context, `${path}.enddatum`),
    isClosureDay: optionalBoolean(entry.istSchliesstag, context, `${path}.istSchliesstag`),
    isHoliday: optionalBoolean(entry.istFeiertag, context, `${path}.istFeiertag`),
    description: optionalString(entry.beschreibung, context, `${path}.beschreibung`),
    raw: entry,
  };
}

function parseBoardPost(value: unknown, context: ParseContext, path: string): BoardPost {
  const post = requiredRecord(value, context, path);
  return {
    id: requiredNumber(post.id, context, `${path}.id`),
    facilityId: optionalNumber(post.einrichtungId, context, `${path}.einrichtungId`),
    projectGroupId: optionalNumber(post.projektgruppeId, context, `${path}.projektgruppeId`),
    date: optionalString(post.datum, context, `${path}.datum`),
    title: optionalString(post.titel, context, `${path}.titel`),
    text: optionalString(post.text, context, `${path}.text`),
    endsAt: optionalString(post.ende, context, `${path}.ende`),
    attachments: parseAttachmentList(post.anhaenge, context, `${path}.anhaenge`),
    raw: post,
  };
}

function parseInboxItem(value: unknown, context: ParseContext, path: string, depth: number): InboxItem {
  if (depth > 20) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} is nested too deeply.`);
  }
  const item = requiredRecord(value, context, path);
  const messageValue = optionalRecord(item.nachricht);
  const followUpsValue = item.unterNachrichtToEmpfaengerList;
  let followUps: InboxItem[] = [];
  if (followUpsValue !== undefined && followUpsValue !== null) {
    const list = requiredArray(followUpsValue, context, `${path}.unterNachrichtToEmpfaengerList`);
    followUps = list.map((entry, index) =>
      parseInboxItem(entry, context, `${path}.unterNachrichtToEmpfaengerList[${index}]`, depth + 1),
    );
  }
  return {
    id: requiredNumber(item.id, context, `${path}.id`),
    kindId: optionalNumber(item.kindId, context, `${path}.kindId`),
    initialId: optionalNumber(item.initialId, context, `${path}.initialId`),
    nextId: optionalNumber(item.nextId, context, `${path}.nextId`),
    readAt: optionalString(item.abrufDatum, context, `${path}.abrufDatum`),
    answered: optionalBoolean(item.istBeantwortet, context, `${path}.istBeantwortet`),
    deleted: optionalBoolean(item.istGeloescht, context, `${path}.istGeloescht`),
    refused: optionalBoolean(item.istVerweigert, context, `${path}.istVerweigert`),
    status: optionalNumber(item.status, context, `${path}.status`),
    message: messageValue ? parseInboxMessage(messageValue, context, `${path}.nachricht`) : null,
    followUps,
    raw: item,
  };
}

function parseInboxMessage(value: Record<string, unknown>, context: ParseContext, path: string): InboxMessage {
  return {
    id: requiredNumber(value.id, context, `${path}.id`),
    facilityId: optionalNumber(value.einrichtungId, context, `${path}.einrichtungId`),
    initialId: optionalNumber(value.initialId, context, `${path}.initialId`),
    previousId: optionalNumber(value.previousId, context, `${path}.previousId`),
    date: optionalString(value.datum, context, `${path}.datum`),
    title: optionalString(value.titel, context, `${path}.titel`),
    text: optionalString(value.text, context, `${path}.text`),
    requiresConfirmation: optionalBoolean(
      value.istBestaetigungspflichtig,
      context,
      `${path}.istBestaetigungspflichtig`,
    ),
    type: optionalNumber(value.typ, context, `${path}.typ`),
    allowParentReply: optionalBoolean(value.erlaubeAntwortEltern, context, `${path}.erlaubeAntwortEltern`),
    replyDeadline: optionalString(value.rueckmeldefrist, context, `${path}.rueckmeldefrist`),
    attachments: parseAttachmentList(value.anhaenge, context, `${path}.anhaenge`),
    raw: value,
  };
}

function parseAttachment(value: unknown, context: ParseContext, path: string): AttachmentRef {
  const attachment = requiredRecord(value, context, path);
  return {
    id: requiredNumber(attachment.id, context, `${path}.id`),
    name: optionalString(attachment.name, context, `${path}.name`),
    extension: optionalString(attachment.endung, context, `${path}.endung`),
    mimeType: optionalString(attachment.mimeType, context, `${path}.mimeType`),
    isAvailable: optionalBoolean(attachment.istDateiVorhanden, context, `${path}.istDateiVorhanden`),
    raw: attachment,
  };
}

function parseFacility(value: Record<string, unknown>, context: ParseContext, path: string): FacilitySummary {
  const stammdaten = optionalRecord(value.currentStammdaten);
  return {
    id: requiredNumber(value.id, context, `${path}.id`),
    externalId: optionalNumber(value.idExtern, context, `${path}.idExtern`),
    name: stammdaten ? optionalString(stammdaten.name, context, `${path}.currentStammdaten.name`) : null,
    postInboxActive: optionalBoolean(value.istPosteingangAktiv, context, `${path}.istPosteingangAktiv`),
    calendarActive: optionalBoolean(value.istKalenderAktiv, context, `${path}.istKalenderAktiv`),
    vppActive: optionalBoolean(value.istVppAktiv, context, `${path}.istVppAktiv`),
    raw: value,
  };
}

function parseNamedGroups(value: unknown, context: ParseContext, path: string): NamedGroup[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  return list.map((entry, index) => {
    const groupPath = `${path}[${index}]`;
    const group = requiredRecord(entry, context, groupPath);
    return {
      id: requiredNumber(group.id, context, `${groupPath}.id`),
      name: optionalString(group.name, context, `${groupPath}.name`),
      raw: group,
    };
  });
}

function groupNames(
  value: unknown,
  key: "gruppe" | "projektgruppe",
  context: ParseContext,
  path: string,
): string[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  const names: string[] = [];
  for (const [index, entry] of list.entries()) {
    const link = requiredRecord(entry, context, `${path}[${index}]`);
    const group = optionalRecord(link[key]);
    const name = group ? optionalString(group.name, context, `${path}[${index}].${key}.name`) : null;
    const trimmed = name?.trim();
    if (trimmed) names.push(trimmed);
  }
  return names;
}

function requiredArray(value: unknown, context: ParseContext, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be an array.`);
  }
  return value;
}

function requiredRecord(value: unknown, context: ParseContext, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function requiredNumber(value: unknown, context: ParseContext, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a number.`);
  }
  return value;
}

function optionalNumber(value: unknown, context: ParseContext, path: string): number | null {
  if (value === undefined || value === null) return null;
  return requiredNumber(value, context, path);
}

function optionalString(value: unknown, context: ParseContext, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, context: ParseContext, path: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a boolean.`);
  }
  return value;
}

function optionalTotal(value: unknown, context: ParseContext): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new UnexpectedResponseError(context.endpoint, context.status, "total must be a non-negative integer.");
  }
  return value;
}
