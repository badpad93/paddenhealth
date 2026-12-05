import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one } from './db';
import { Access, can, permittedProfiles } from './authz';
import { badRequest, conflict, notFound } from './errors';
import { expandRRule, isValidZone, validateRRule } from './time';

export const EVENT_TYPES = ['work', 'appointment', 'workout', 'meal', 'medication', 'task', 'other'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type Flexibility = 'fixed' | 'flexible';
export type FlexWindow = 'same_day' | 'week' | 'custom';

/** Defaults: work, appointments, medication reminders and imported events are Fixed; planner workouts/meal prep Flexible. */
export function defaultFlexibility(type: EventType, source: string): Flexibility {
  if (source === 'google' || source === 'import') return 'fixed';
  if (type === 'work' || type === 'appointment' || type === 'medication') return 'fixed';
  if (source === 'planner' && (type === 'workout' || type === 'meal')) return 'flexible';
  return 'fixed';
}

/** Compute the concrete [flex_start, flex_end] dates for a flexible event in the person's local calendar. */
export function flexBounds(start: Date, tz: string, window: FlexWindow, custom?: { start?: string; end?: string }) {
  const local = DateTime.fromJSDate(start, { zone: tz });
  if (window === 'same_day') return { flex_start: local.toISODate()!, flex_end: local.toISODate()! };
  if (window === 'week') {
    const mon = local.startOf('week'); // ISO week: Monday..Sunday
    return { flex_start: mon.toISODate()!, flex_end: mon.plus({ days: 6 }).toISODate()! };
  }
  if (!custom?.start || !custom?.end || custom.end < custom.start) throw badRequest('custom flexible window needs start <= end dates');
  return { flex_start: custom.start, flex_end: custom.end };
}

export interface EventRow {
  id: string; household_id: string; type: EventType; title: string; location: string | null;
  start_at: Date; end_at: Date; time_zone: string; all_day: boolean; status: string;
  subject_profile_id: string | null; flexibility: Flexibility; flex_window: FlexWindow | null;
  flex_start: string | null; flex_end: string | null; rrule: string | null; series_id: string | null;
  original_start: Date | null; source: string; manual_override: boolean; locked: boolean;
  completed_at: Date | null; notes: string | null; version: number; created_by: string | null;
  participants?: { profile_id: string; role: string }[];
}

export interface Occurrence {
  id: string;               // stable occurrence id
  eventId: string;          // row to edit (master for generated occurrences)
  seriesId: string | null;
  originalStart: string | null;
  recurring: boolean;
  type: EventType;
  title: string;
  location: string | null;
  start: string;
  end: string;
  timeZone: string;
  allDay: boolean;
  status: string;
  flexibility: Flexibility;
  flexWindow: FlexWindow | null;
  flexStart: string | null;
  flexEnd: string | null;
  source: string;
  locked: boolean;
  manualOverride: boolean;
  completed: boolean;
  subjectProfileId: string | null;
  participants: { profileId: string; role: string }[];
  visitId: string | null;
  canEdit: boolean;
  version: number;
  syncDestination: string | null;
  externalTitle: string | null;
}

const occId = (masterId: string, start: Date) => `${masterId}:${start.toISOString()}`;
export function parseOccurrenceId(id: string): { eventId: string; originalStart: Date | null } {
  const i = id.indexOf(':');
  if (i < 0) return { eventId: id, originalStart: null };
  const d = new Date(id.slice(i + 1));
  if (isNaN(+d)) throw badRequest('bad occurrence id');
  return { eventId: id.slice(0, i), originalStart: d };
}

function redactTitle(access: Access, e: EventRow): string {
  // Medication reminder titles reveal medication details; require medications access on the subject.
  if (e.type === 'medication' && e.subject_profile_id && !can(access, e.subject_profile_id, 'medications', 'view')) return 'Medication reminder';
  return e.title;
}

function canEditEvent(access: Access, e: EventRow) {
  const ps = e.participants ?? [];
  return ps.length > 0 && ps.every((p) => can(access, p.profile_id, 'calendar', 'edit'));
}

function toOcc(access: Access, e: EventRow, visitId: string | null, start?: Date, end?: Date, masterId?: string): Occurrence {
  const s = start ?? e.start_at;
  const en = end ?? e.end_at;
  return {
    id: masterId ? occId(masterId, s) : e.id,
    eventId: e.id,
    seriesId: masterId ?? e.series_id,
    originalStart: masterId ? s.toISOString() : e.original_start?.toISOString() ?? null,
    recurring: !!(masterId || e.series_id || e.rrule),
    type: e.type, title: redactTitle(access, e), location: e.location,
    start: s.toISOString(), end: en.toISOString(), timeZone: e.time_zone, allDay: e.all_day, status: e.status,
    flexibility: e.flexibility, flexWindow: e.flex_window, flexStart: e.flex_start, flexEnd: e.flex_end,
    source: e.source, locked: e.locked, manualOverride: e.manual_override, completed: !!e.completed_at,
    subjectProfileId: e.subject_profile_id,
    participants: (e.participants ?? []).map((p) => ({ profileId: p.profile_id, role: p.role })),
    visitId: visitId && e.subject_profile_id && can(access, e.subject_profile_id, 'visits', 'view') ? visitId : null,
    canEdit: canEditEvent(access, e), version: e.version,
    syncDestination: (e as any).sync_destination ?? null, externalTitle: (e as any).external_title ?? null,
  };
}

const EVENT_SELECT = `
  SELECT e.*, v.id AS visit_id,
    COALESCE((SELECT json_agg(json_build_object('profile_id', ep.profile_id, 'role', ep.role) ORDER BY ep.role DESC, ep.profile_id)
              FROM event_participants ep WHERE ep.event_id = e.id), '[]') AS participants
  FROM events e LEFT JOIN visits v ON v.event_id = e.id`;

/** Raw rows for every event touching `profileIds` in a range, ignoring viewer permissions. Server-internal only. */
export async function rawEventsFor(db: Db, householdId: string, profileIds: string[], from: Date, to: Date, types: string[] = []) {
  const typeClause = types.length ? `AND e.type = ANY($5)` : '';
  const params: unknown[] = [householdId, profileIds, from, to];
  if (types.length) params.push(types);
  const rows = await many<EventRow & { visit_id: string | null }>(db, `${EVENT_SELECT}
    WHERE e.household_id = $1
      AND EXISTS (SELECT 1 FROM event_participants ep WHERE ep.event_id = e.id AND ep.profile_id = ANY($2))
      ${typeClause}
      AND (
        (e.rrule IS NULL AND e.start_at < $4 AND e.end_at > $3)
        OR (e.rrule IS NOT NULL AND e.start_at < $4)
      )`, params);
  return rows;
}

export interface Expanded { row: EventRow & { visit_id: string | null }; start: Date; end: Date; masterId?: string }

/** Expand recurring masters and apply one-occurrence exceptions. */
export async function expand(db: Db, rows: (EventRow & { visit_id: string | null })[], from: Date, to: Date): Promise<Expanded[]> {
  const out: Expanded[] = [];
  const masters = rows.filter((r) => r.rrule);
  // Every override of these masters (even ones whose participants were filtered out) suppresses the generated occurrence.
  const overrideKeys = new Set<string>();
  if (masters.length) {
    const ovs = await many(db, `SELECT series_id, original_start FROM events WHERE series_id = ANY($1)`, [masters.map((m) => m.id)]);
    for (const o of ovs) overrideKeys.add(occId(o.series_id, o.original_start));
  }
  for (const r of rows) {
    if (r.rrule) {
      const dur = +r.end_at - +r.start_at;
      for (const s of expandRRule(r.rrule, r.start_at, r.time_zone, new Date(+from - dur), to)) {
        const e = new Date(+s + dur);
        if (e <= from) continue;
        if (overrideKeys.has(occId(r.id, s))) continue;
        out.push({ row: r, start: s, end: e, masterId: r.id });
      }
    } else if (r.start_at < to && r.end_at > from) {
      out.push({ row: r, start: r.start_at, end: r.end_at });
    }
  }
  out.sort((a, b) => +a.start - +b.start);
  return out;
}

export interface ListFilter { from: Date; to: Date; personIds?: string[]; types?: string[]; includeCancelled?: boolean }

/** Master calendar: every permitted event, filtered by (any selected person) AND (any selected type). Shared events appear once. */
export async function listEvents(db: Db, access: Access, f: ListFilter): Promise<Occurrence[]> {
  const visible = permittedProfiles(access, 'calendar', 'view');
  const selected = f.personIds?.length ? f.personIds.filter((p) => visible.includes(p)) : visible;
  if (!selected.length) return [];
  const types = (f.types ?? []).filter((t) => (EVENT_TYPES as readonly string[]).includes(t));
  const rows = await rawEventsFor(db, access.actor.householdId, selected, f.from, f.to, types);
  const expanded = await expand(db, rows, f.from, f.to);
  return expanded
    .filter((x) => f.includeCancelled || x.row.status !== 'cancelled')
    .map((x) => toOcc(access, x.row, x.row.visit_id, x.start, x.end, x.masterId));
}

/**
 * Free/busy for a set of people. Events the viewer can see are returned with details; events they cannot
 * see are returned only as opaque busy blocks; people whose availability the viewer cannot access are omitted.
 */
export async function availability(db: Db, access: Access, profileIds: string[], from: Date, to: Date) {
  const result: Record<string, { start: string; end: string; eventId?: string; title?: string; busy: true }[] | null> = {};
  for (const pid of profileIds) {
    if (!can(access, pid, 'availability', 'view')) { result[pid] = null; continue; }
    const rows = await rawEventsFor(db, access.actor.householdId, [pid], from, to);
    const exp = await expand(db, rows, from, to);
    result[pid] = exp.filter((x) => x.row.status !== 'cancelled').map((x) => {
      const visible = (x.row.participants ?? []).some((p) => can(access, p.profile_id, 'calendar', 'view'));
      return visible
        ? { start: x.start.toISOString(), end: x.end.toISOString(), eventId: x.masterId ? occId(x.masterId, x.start) : x.row.id, title: redactTitle(access, x.row), busy: true as const }
        : { start: x.start.toISOString(), end: x.end.toISOString(), busy: true as const };
    });
  }
  return result;
}

export async function getEventRow(db: Db, id: string): Promise<(EventRow & { visit_id: string | null }) | null> {
  return one(db, `${EVENT_SELECT} WHERE e.id = $1`, [id]);
}

/** Load an event the actor may see (participant visibility rule), else 404. */
export async function getVisibleEvent(db: Db, access: Access, id: string) {
  const e = await getEventRow(db, id);
  if (!e || e.household_id !== access.actor.householdId) throw notFound();
  const visible = (e.participants ?? []).some((p) => can(access, p.profile_id, 'calendar', 'view'));
  if (!visible) throw notFound();
  return e;
}

export function occurrenceView(access: Access, e: EventRow & { visit_id: string | null }) { return toOcc(access, e, e.visit_id); }

export interface CreateEventInput {
  type: EventType; title: string; start: string; end: string; timeZone?: string; allDay?: boolean;
  location?: string | null; notes?: string | null;
  subjectProfileId?: string | null; participantIds?: string[];
  flexibility?: Flexibility; flexWindow?: FlexWindow; flexStart?: string; flexEnd?: string;
  rrule?: string | null; source?: 'manual' | 'planner' | 'google' | 'import'; locked?: boolean;
  syncDestination?: string | null; externalTitle?: string | null;
  visit?: { provider?: string; specialty?: string; location?: string; followUpOf?: string };
}

export async function createEvent(c: PoolClient, access: Access, input: CreateEventInput) {
  const { actor } = access;
  const start = new Date(input.start), end = new Date(input.end);
  if (isNaN(+start) || isNaN(+end) || end < start) throw badRequest('invalid start/end');
  const participants = new Map<string, string>();
  if (input.subjectProfileId) participants.set(input.subjectProfileId, 'subject');
  for (const p of input.participantIds ?? []) if (!participants.has(p)) participants.set(p, 'attendee');
  if (!participants.size) participants.set(actor.profileId, 'attendee');
  for (const pid of participants.keys()) {
    if (!access.householdProfileIds.includes(pid)) throw badRequest('unknown participant');
    if (!can(access, pid, 'calendar', 'edit')) throw notFound();
  }
  const subjectTz = input.subjectProfileId
    ? (await one(c, `SELECT time_zone FROM profiles WHERE id=$1`, [input.subjectProfileId]))?.time_zone
    : (await one(c, `SELECT time_zone FROM profiles WHERE id=$1`, [[...participants.keys()][0]]))?.time_zone;
  const tz = input.timeZone ?? subjectTz ?? 'UTC';
  if (!isValidZone(tz)) throw badRequest('invalid time zone');
  if (input.rrule && !validateRRule(input.rrule)) throw badRequest('invalid recurrence rule');
  const source = input.source ?? 'manual';
  const flexibility = input.flexibility ?? defaultFlexibility(input.type, source);
  let flex = { flex_window: null as FlexWindow | null, flex_start: null as string | null, flex_end: null as string | null };
  if (flexibility === 'flexible') {
    const w = input.flexWindow ?? 'same_day';
    const b = flexBounds(start, tz, w, { start: input.flexStart, end: input.flexEnd });
    flex = { flex_window: w, ...b };
  }
  if (input.type === 'appointment' && input.subjectProfileId && !can(access, input.subjectProfileId, 'visits', 'edit')) throw notFound();

  if (input.syncDestination) await assertDestination(c, access, input.syncDestination);
  const ev = await one<EventRow>(c, `INSERT INTO events (household_id, type, title, location, start_at, end_at, time_zone, all_day,
      subject_profile_id, flexibility, flex_window, flex_start, flex_end, rrule, source, locked, notes, created_by, sync_destination, external_title)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
    [actor.householdId, input.type, input.title, input.location ?? null, start, end, tz, input.allDay ?? false,
      input.subjectProfileId ?? null, flexibility, flex.flex_window, flex.flex_start, flex.flex_end,
      input.rrule ? input.rrule.replace(/^RRULE:/, '') : null, source, input.locked ?? false, input.notes ?? null, actor.profileId,
      input.syncDestination ?? null, input.externalTitle ?? null]);
  for (const [pid, role] of participants) {
    await c.query(`INSERT INTO event_participants(event_id, profile_id, role) VALUES ($1,$2,$3)`, [ev!.id, pid, role]);
  }
  let visitId: string | null = null;
  // Creating an appointment creates a linked visit under the patient's profile.
  if (input.type === 'appointment' && input.subjectProfileId) {
    const v = input.visit ?? {};
    if (v.followUpOf) {
      const prev = await one(c, `SELECT subject_profile_id FROM visits WHERE id=$1 AND household_id=$2`, [v.followUpOf, actor.householdId]);
      if (!prev || prev.subject_profile_id !== input.subjectProfileId) throw badRequest('follow-up must belong to the same patient');
    }
    const visit = await one(c, `INSERT INTO visits (household_id, subject_profile_id, event_id, provider, specialty, location, scheduled_start, follow_up_of, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [actor.householdId, input.subjectProfileId, ev!.id, v.provider ?? null, v.specialty ?? null, v.location ?? input.location ?? null, start, v.followUpOf ?? null, actor.profileId]);
    visitId = visit!.id;
  }
  return { eventId: ev!.id, visitId };
}

/** Create (or find) the one-occurrence exception row for `originalStart` in a recurring series. */
export async function materializeOccurrence(c: PoolClient, master: EventRow, originalStart: Date): Promise<string> {
  const existing = await one(c, `SELECT id FROM events WHERE series_id=$1 AND original_start=$2`, [master.id, originalStart]);
  if (existing) return existing.id;
  const dur = +master.end_at - +master.start_at;
  const created = await one(c, `INSERT INTO events (household_id, type, title, location, start_at, end_at, time_zone, all_day,
      subject_profile_id, flexibility, flex_window, flex_start, flex_end, series_id, original_start, source, locked, notes, created_by, sync_destination, external_title)
    SELECT household_id, type, title, location, $2, $3, time_zone, all_day, subject_profile_id, flexibility, flex_window,
      flex_start, flex_end, id, $2, source, locked, notes, created_by, sync_destination, external_title FROM events WHERE id=$1 RETURNING id`,
    [master.id, originalStart, new Date(+originalStart + dur)]);
  const id = created!.id as string;
  await c.query(`INSERT INTO event_participants(event_id, profile_id, role) SELECT $2, profile_id, role FROM event_participants WHERE event_id=$1`, [master.id, id]);
  if (master.flexibility === 'flexible') {
    const b = flexBounds(originalStart, master.time_zone, master.flex_window ?? 'same_day', { start: master.flex_start ?? undefined, end: master.flex_end ?? undefined });
    await c.query(`UPDATE events SET flex_start=$2, flex_end=$3 WHERE id=$1`, [id, b.flex_start, b.flex_end]);
  }
  return id;
}

export interface UpdateEventInput {
  title?: string; start?: string; end?: string; location?: string | null; notes?: string | null;
  type?: EventType; flexibility?: Flexibility; flexWindow?: FlexWindow; flexStart?: string; flexEnd?: string;
  participantIds?: string[]; rrule?: string | null; locked?: boolean; completed?: boolean; status?: 'confirmed' | 'cancelled';
  syncDestination?: string | null; externalTitle?: string | null;
}

/** A sync destination must be one of the actor's own selected, writable calendars. */
async function assertDestination(c: Db, access: Access, sourceId: string) {
  const s = await one(c, `SELECT 1 FROM calendar_sources s JOIN calendar_connections cc ON cc.id=s.connection_id
    WHERE s.id=$1 AND cc.owner_profile_id=$2 AND s.selected AND s.access_role IN ('owner','writer')`, [sourceId, access.actor.profileId]);
  if (!s) throw badRequest('That calendar is not an available destination');
}

const SNAPSHOT_FIELDS = ['title', 'start_at', 'end_at', 'location', 'notes', 'type', 'flexibility', 'flex_window', 'flex_start', 'flex_end', 'rrule', 'locked', 'status', 'manual_override', 'completed_at'] as const;

export async function snapshotEvent(db: Db, id: string) {
  return one(db, `SELECT e.*, (SELECT json_agg(json_build_object('profile_id', profile_id, 'role', role)) FROM event_participants WHERE event_id=e.id) AS participants FROM events e WHERE id=$1`, [id]);
}

/**
 * Update an event. `scope` = 'series' edits the master; 'occurrence' (with an occurrence id) materializes or edits
 * a one-occurrence exception. Optimistic concurrency via `expectedVersion`.
 */
export async function updateEvent(c: PoolClient, access: Access, occurrenceId: string, patch: UpdateEventInput,
  opts: { scope?: 'occurrence' | 'series'; expectedVersion?: number; markManual?: boolean } = {}) {
  const { eventId, originalStart } = parseOccurrenceId(occurrenceId);
  const ev = await getVisibleEvent(c, access, eventId);
  if (!canEditEvent(access, ev)) throw notFound();
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== ev.version) {
    throw conflict('This event changed since you loaded it', { currentVersion: ev.version });
  }
  let targetId = ev.id;
  if (ev.rrule && originalStart && opts.scope !== 'series') {
    // Materialize the occurrence as an override row (one-occurrence exception), preserving the series.
    targetId = await materializeOccurrence(c, ev, originalStart);
  } else if (ev.series_id && opts.scope === 'series') {
    targetId = ev.series_id;
  }
  const target = (await getEventRow(c, targetId))!;
  const sets: string[] = [];
  const vals: unknown[] = [targetId];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (patch.title !== undefined) set('title', patch.title);
  if (patch.location !== undefined) set('location', patch.location);
  if (patch.notes !== undefined) set('notes', patch.notes);
  if (patch.type !== undefined) set('type', patch.type);
  if (patch.locked !== undefined) set('locked', patch.locked);
  if (patch.status !== undefined) set('status', patch.status);
  if (patch.syncDestination !== undefined) { if (patch.syncDestination) await assertDestination(c, access, patch.syncDestination); set('sync_destination', patch.syncDestination); }
  if (patch.externalTitle !== undefined) set('external_title', patch.externalTitle);
  if (patch.completed !== undefined) set('completed_at', patch.completed ? new Date() : null);
  if (patch.rrule !== undefined) {
    if (target.series_id) throw badRequest('cannot set recurrence on a single occurrence');
    if (patch.rrule && !validateRRule(patch.rrule)) throw badRequest('invalid recurrence rule');
    set('rrule', patch.rrule ? patch.rrule.replace(/^RRULE:/, '') : null);
  }
  let newStart = target.start_at, newEnd = target.end_at;
  if (patch.start !== undefined || patch.end !== undefined) {
    newStart = patch.start ? new Date(patch.start) : target.start_at;
    // Preserve duration when only the start moves.
    newEnd = patch.end ? new Date(patch.end) : new Date(+newStart + (+target.end_at - +target.start_at));
    if (isNaN(+newStart) || isNaN(+newEnd) || newEnd < newStart) throw badRequest('invalid start/end');
    set('start_at', newStart); set('end_at', newEnd);
  }
  const flexibility = patch.flexibility ?? target.flexibility;
  if (patch.flexibility !== undefined) set('flexibility', patch.flexibility);
  if (flexibility === 'flexible' && (patch.flexWindow || patch.flexibility === 'flexible')) {
    const w = patch.flexWindow ?? target.flex_window ?? 'same_day';
    const b = flexBounds(newStart, target.time_zone, w, { start: patch.flexStart ?? target.flex_start ?? undefined, end: patch.flexEnd ?? target.flex_end ?? undefined });
    set('flex_window', w); set('flex_start', b.flex_start); set('flex_end', b.flex_end);
  } else if (patch.flexibility === 'fixed') {
    set('flex_window', null); set('flex_start', null); set('flex_end', null);
  }
  // A person's direct edit of a planner item is a manual override that later replans/syncs respect.
  if (opts.markManual !== false && target.source === 'planner' && (patch.start || patch.end)) set('manual_override', true);
  sets.push('version = version + 1', 'updated_at = now()');
  await c.query(`UPDATE events SET ${sets.join(', ')} WHERE id = $1`, vals);
  if (patch.participantIds) {
    for (const pid of patch.participantIds) {
      if (!access.householdProfileIds.includes(pid) || !can(access, pid, 'calendar', 'edit')) throw notFound();
    }
    await c.query(`DELETE FROM event_participants WHERE event_id=$1 AND role='attendee' AND NOT (profile_id = ANY($2))`, [targetId, patch.participantIds]);
    for (const pid of patch.participantIds) {
      await c.query(`INSERT INTO event_participants(event_id, profile_id, role) VALUES ($1,$2,'attendee') ON CONFLICT DO NOTHING`, [targetId, pid]);
    }
  }
  // Keep the linked visit's scheduled time in step; cancelling the event preserves the visit record.
  if (patch.start) await c.query(`UPDATE visits SET scheduled_start=$2, updated_at=now() WHERE event_id=$1`, [targetId, newStart]);
  if (patch.status === 'cancelled') await c.query(`UPDATE visits SET status='cancelled', updated_at=now() WHERE event_id=$1 AND status='scheduled'`, [targetId]);
  if (patch.status === 'confirmed') await c.query(`UPDATE visits SET status='scheduled', updated_at=now() WHERE event_id=$1 AND status='cancelled'`, [targetId]);
  return { eventId: targetId };
}

export { SNAPSHOT_FIELDS };
