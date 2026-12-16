import { createHash } from "node:crypto";
import path from "node:path";
import { mutateOnce } from "./m365-actions.js";

export const CALENDAR_ACTIONS = [
  "calendar_list",
  "calendar_events",
  "calendar_read",
  "calendar_create",
];
const SELECT = "id,subject,start,end,location,webLink,isCancelled,transactionId,attendees";
const id = (value) => {
  if (typeof value !== "string" || !/^[^/\s]{8,400}$/.test(value))
    throw new Error("A valid calendar/event id is required");
  return encodeURIComponent(value);
};

function instant(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error("Calendar times require a complete ISO timestamp with timezone offset");
  const local = new Date(value.slice(0, 19) + "Z");
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== value.slice(0, 19))
    throw new Error("Invalid calendar date/time");
  return new Date(value).toISOString();
}

function range(input) {
  const start = instant(input.startTime),
    end = instant(input.endTime);
  if (
    Date.parse(end) <= Date.parse(start) ||
    Date.parse(end) - Date.parse(start) > 366 * 86400000
  ) {
    throw new Error("endTime must follow startTime within 366 days");
  }
  return { start, end };
}

function event(value) {
  return {
    eventId: value.id,
    subject: value.subject,
    start: value.start,
    end: value.end,
    location: value.location?.displayName ?? null,
    webLink: value.webLink ?? null,
    isCancelled: value.isCancelled ?? false,
    transactionId: value.transactionId ?? null,
  };
}

/** Uses the mail tool's current requester/connection guard and mutation owner. */
export async function calendarAction({
  request,
  root,
  mailbox,
  requester,
  config,
  input,
  verifyCurrent,
  audit,
}) {
  if (root !== "/me" && root !== `/users/${encodeURIComponent(mailbox)}`)
    throw new Error("Calendar route does not match the selected mailbox");
  const calendar = input.calendarId
    ? `${root}/calendars/${id(input.calendarId)}`
    : `${root}/calendar`;
  const limit = input.maxResults ?? 15;
  if (!Number.isInteger(limit) || limit < 1 || limit > 15)
    throw new Error("maxResults must be between 1 and 15");
  if (input.action === "calendar_list") {
    const result = await request(
      `${root}/calendars?$top=${limit}&$select=id,name,owner,canEdit,isDefaultCalendar`,
    );
    await verifyCurrent();
    return { calendars: result.value ?? [], truncated: Boolean(result["@odata.nextLink"]) };
  }
  if (input.action === "calendar_read") {
    const saved = await request(`${calendar}/events/${id(input.eventId)}?$select=${SELECT}`);
    await verifyCurrent();
    return event(saved);
  }
  const { start, end } = range(input);
  if (input.action === "calendar_events") {
    const query = new URLSearchParams({
      startDateTime: start,
      endDateTime: end,
      $top: String(limit),
      $select: SELECT,
    });
    const result = await request(`${calendar}/calendarView?${query}`);
    await verifyCurrent();
    return {
      events: (result.value ?? []).map(event),
      truncated: Boolean(result["@odata.nextLink"]),
    };
  }
  if (input.action !== "calendar_create") throw new Error("Unsupported calendar action");
  if (typeof input.subject !== "string" || !input.subject.trim() || input.subject.length > 500)
    throw new Error("A subject of 1–500 characters is required");
  if (
    input.location !== undefined &&
    (typeof input.location !== "string" || input.location.length > 1000)
  )
    throw new Error("location must be at most 1000 characters");
  // A personal calendar entry has no attendees and sends no invitations.
  const transactionId = createHash("sha256")
    .update(JSON.stringify([requester.email, mailbox, input.operationId]))
    .digest("hex");
  const fields = {
    subject: input.subject,
    start: { dateTime: start.slice(0, -1), timeZone: "UTC" },
    end: { dateTime: end.slice(0, -1), timeZone: "UTC" },
    transactionId,
    ...(input.location === undefined ? {} : { location: { displayName: input.location } }),
  };
  return mutateOnce(
    path.join(path.dirname(config.m365Mail.auditLog), "m365-mail-operations"),
    [requester.email, mailbox],
    input,
    verifyCurrent,
    async (checkpoint) => {
      await audit({ phase: "write-started", operationId: input.operationId });
      const created = await request(`${calendar}/events`, { method: "POST", body: fields });
      await checkpoint({ eventId: created.id, stage: "calendar-event-created" });
      const saved = await request(`${calendar}/events/${id(created.id)}?$select=${SELECT}`);
      const matchesTime = (value, expected) =>
        value?.timeZone === "UTC" && Date.parse(value.dateTime + "Z") === Date.parse(expected);
      if (
        saved.subject !== fields.subject ||
        saved.transactionId !== transactionId ||
        saved.isCancelled ||
        saved.attendees?.length ||
        !matchesTime(saved.start, start) ||
        !matchesTime(saved.end, end) ||
        (input.location !== undefined && saved.location?.displayName !== input.location)
      ) {
        throw new Error(
          "Calendar entry was created but readback did not match; inspect it before retrying",
        );
      }
      await audit({
        phase: "write-completed",
        operationId: input.operationId,
        eventId: saved.id,
        verified: true,
      });
      return { ...event(saved), verified: true, invitationsSent: false };
    },
  );
}
