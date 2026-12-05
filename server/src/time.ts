import { DateTime } from 'luxon';
import * as rruleNs from 'rrule';
// rrule ships CJS for Node and ESM for bundlers; normalise both shapes.
const rruleMod: typeof rruleNs = (rruleNs as any).RRule ? rruleNs : (rruleNs as any).default;
const { RRule, rrulestr } = rruleMod;

/**
 * Expand an RRULE in the event's own time zone, so a 9:00 shift stays at 9:00 local across DST.
 * Approach: expand on "floating" wall-clock times (represented as UTC), then interpret each in `tz`.
 * Returns occurrence starts (UTC JS Dates) whose start falls in [from, to).
 */
export function expandRRule(rrule: string, dtstart: Date, tz: string, from: Date, to: Date, limit = 2000): Date[] {
  const localStart = DateTime.fromJSDate(dtstart, { zone: tz });
  const floatingStart = new Date(Date.UTC(localStart.year, localStart.month - 1, localStart.day, localStart.hour, localStart.minute, localStart.second));
  const opts = RRule.parseString(rrule.replace(/^RRULE:/, ''));
  // UNTIL is given in UTC by RFC 5545; convert it into floating wall time for comparison.
  if (opts.until) {
    const u = DateTime.fromJSDate(opts.until, { zone: tz });
    opts.until = new Date(Date.UTC(u.year, u.month - 1, u.day, u.hour, u.minute, u.second));
  }
  const rule = new RRule({ ...opts, dtstart: floatingStart, tzid: undefined });
  // Pad the window by a day each side in floating space, then filter precisely in real time.
  const fFrom = new Date(from.getTime() - 36 * 3600e3);
  const fTo = new Date(to.getTime() + 36 * 3600e3);
  const out: Date[] = [];
  for (const f of rule.between(fFrom, fTo, true)) {
    const real = DateTime.fromObject(
      { year: f.getUTCFullYear(), month: f.getUTCMonth() + 1, day: f.getUTCDate(), hour: f.getUTCHours(), minute: f.getUTCMinutes(), second: f.getUTCSeconds() },
      { zone: tz },
    ).toJSDate();
    if (real >= from && real < to) out.push(real);
    if (out.length >= limit) break;
  }
  return out;
}

export function validateRRule(rrule: string): boolean {
  try { rrulestr(rrule.replace(/^RRULE:/, '')); RRule.parseString(rrule.replace(/^RRULE:/, '')); return true; } catch { return false; }
}

export function isValidZone(tz: string) { return DateTime.local().setZone(tz).isValid; }

/** Local calendar date (YYYY-MM-DD) of an instant in a zone. */
export const localDate = (d: Date, tz: string) => DateTime.fromJSDate(d, { zone: tz }).toISODate()!;
