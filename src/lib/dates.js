// ── Dates in Nashville time ─────────────────────────────────────────────────
// The booking site stores scheduled_start as Nashville wall-clock time with no
// zone ("2026-12-15T08:00:00"), so "today" has to be Nashville's date too.
//
// new Date().toISOString() gives the UTC date, which rolls over to tomorrow at
// 6 PM Central (7 PM in summer). Used for "today", it made a Wash Pro's own
// same-day jobs vanish from the app every evening.

const BUSINESS_TZ = "America/Chicago";

// "YYYY-MM-DD" for the current day in Nashville. en-CA formats as ISO.
export function nashvilleToday(now = new Date()) {
  return now.toLocaleDateString("en-CA", { timeZone: BUSINESS_TZ });
}

// The calendar day of a scheduled_start value, as stored.
export function scheduledDay(scheduledStart) {
  return (scheduledStart || "").slice(0, 10);
}
