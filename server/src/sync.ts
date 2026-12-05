// Two-way Google Calendar sync: scheduling fields only. Clinical notes, attachments, medication details,
// diagnoses and locations never leave the tracker.
import { afterScheduleChange, type ReplanResult } from './planner';
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import { getPool, many, one, tx } from './db';
import { record, openChangeSet } from './history';
import { materializeOccurrence, EventRow, getEventRow } from './calendar';
import {
  ConnectionCtx, deterministicId, FakeGoogleCalendar, GEvent, GoogleCalendarApi, GoogleError, GoogleHttpApi, instanceId,
} from './google';

export interface SyncFields { title: string; start: string; end: string; rrule: string | null; status: 'confirmed' | 'cancelled' }
const KEYS: (keyof SyncFields)[] = ['title', 'start', 'end', 'rrule', 'status'];
export const DISCREET_DEFAULT_TITLE = 'Busy';

// ---- adapter selection --------------------------------------------------------------------------
let fixtureApi: FakeGoogleCalendar | null = null;
export function getFixtureApi(): FakeGoogleCalendar {
  if (!fixtureApi) {
    fixtureApi = new FakeGoogleCalendar();
    fixtureApi.addCalendar('work@fixture', 'Work (fixture)', 'owner');
    fixtureApi.addCalendar('family@fixture', 'Family (fixture)', 'writer');
    fixtureApi.addCalendar('holidays@fixture', 'Holidays (fixture, read-only)', 'reader');
  }
  return fixtureApi;
}
export function setFixtureApi(api: FakeGoogleCalendar | null) { fixtureApi = api; }
const httpApi = new GoogleHttpApi(async (id, enc) => { await getPool().query(`UPDATE calendar_connections SET tokens_encrypted=$2 WHERE id=$1`, [id, enc]); });
export const apiFor = (provider: string): GoogleCalendarApi => (provider === 'google_fixture' ? getFixtureApi() : httpApi);

// ---- field mapping ------------------------------------------------------------------------------
const iso = (d: Date | string) => new Date(d).toISOString();
function gTime(t: { dateTime?: string; date?: string } | undefined, tz: string): string {
  if (t?.dateTime) return iso(t.dateTime);
  if (t?.date) return DateTime.fromISO(t.date, { zone: tz }).toUTC().toISO()!.replace(/\.\d{3}Z$/, '.000Z');
  throw new Error('event without time');
}
export function fromGoogle(item: GEvent, tz: string): SyncFields {
  const rule = item.recurrence?.find((r) => r.startsWith('RRULE:'))?.slice(6) ?? null;
  return {
    title: item.summary ?? '(no title)', start: gTime(item.start, tz), end: gTime(item.end ?? item.start, tz),
    rrule: rule, status: item.status === 'cancelled' ? 'cancelled' : 'confirmed',
  };
}
export function fromEvent(e: EventRow & { external_title?: string | null }, direction: 'pulled' | 'pushed'): SyncFields {
  return {
    title: direction === 'pushed' ? e.external_title || DISCREET_DEFAULT_TITLE : e.title,
    start: iso(e.start_at), end: iso(e.end_at), rrule: e.rrule, status: e.status as SyncFields['status'],
  };
}
function toGoogle(f: Partial<SyncFields>, tz: string): Partial<GEvent> {
  const g: Partial<GEvent> = {};
  if (f.title !== undefined) g.summary = f.title;
  if (f.start !== undefined) g.start = { dateTime: f.start, timeZone: tz };
  if (f.end !== undefined) g.end = { dateTime: f.end, timeZone: tz };
  if (f.rrule !== undefined) g.recurrence = f.rrule ? [`RRULE:${f.rrule}`] : [];
  if (f.status !== undefined) g.status = f.status;
  return g;
}
const changedKeys = (a: SyncFields, b: SyncFields) => KEYS.filter((k) => (a[k] ?? null) !== (b[k] ?? null));
const pick = (f: SyncFields, keys: (keyof SyncFields)[]) => Object.fromEntries(keys.map((k) => [k, f[k]])) as Partial<SyncFields>;

// ---- report -------------------------------------------------------------------------------------
export interface SyncReport {
  sourceId: string; pulled: number; created: number; updated: number; unchanged: number; skipped: number;
  pushed: number; inserted: number; conflicts: number; errors: string[]; changeSetId: string | null; fullResync: boolean;
  replan?: ReplanResult | null;
}

async function applyFieldsToEvent(c: PoolClient, eventId: string, f: Partial<SyncFields>, changeSetId: string, direction: 'pulled' | 'pushed') {
  const before = await one(c, `SELECT title, start_at, end_at, status, rrule, version FROM events WHERE id=$1 FOR UPDATE`, [eventId]);
  const sets: string[] = []; const vals: unknown[] = [eventId];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
  if (f.title !== undefined && direction === 'pulled') set('title', f.title);
  if (f.start !== undefined) set('start_at', f.start);
  if (f.end !== undefined) set('end_at', f.end);
  if (f.rrule !== undefined) set('rrule', f.rrule);
  if (f.status !== undefined) set('status', f.status);
  if (!sets.length) return before!.version as number;
  const after = await one(c, `UPDATE events SET ${sets.join(', ')}, version=version+1, updated_at=now() WHERE id=$1 RETURNING title, start_at, end_at, status, rrule, version`, vals);
  if (f.start !== undefined) await c.query(`UPDATE visits SET scheduled_start=$2, updated_at=now() WHERE event_id=$1`, [eventId, f.start]);
  // Cancelling in Google preserves the linked visit record (only its status changes).
  if (f.status === 'cancelled') await c.query(`UPDATE visits SET status='cancelled', updated_at=now() WHERE event_id=$1 AND status='scheduled'`, [eventId]);
  if (f.status === 'confirmed') await c.query(`UPDATE visits SET status='scheduled', updated_at=now() WHERE event_id=$1 AND status='cancelled'`, [eventId]);
  await record(c, changeSetId, 'events', eventId, 'update', before, after, after!.version);
  return after!.version as number;
}

async function openConflict(c: PoolClient, householdId: string, link: any, eventId: string, base: SyncFields, local: SyncFields, remote: SyncFields, etag: string | undefined) {
  await c.query(`INSERT INTO sync_conflicts (household_id, link_id, event_id, base, local, remote, remote_etag) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (link_id) WHERE status='open' DO UPDATE SET remote=EXCLUDED.remote, local=EXCLUDED.local, remote_etag=EXCLUDED.remote_etag`,
    [householdId, link.id, eventId, base, local, remote, etag ?? null]);
}

/** Process one Google item inside its own transaction. Idempotent: replays are no-ops. */
async function processItem(c: PoolClient, src: any, item: GEvent, report: SyncReport, changeSetId: string) {
  const link = await one(c, `SELECT * FROM calendar_links WHERE source_id=$1 AND external_event_id=$2 FOR UPDATE`, [src.id, item.id]);
  const ownId = item.extendedProperties?.private?.fhtEventId;
  if (!link && ownId && !item.recurringEventId) {
    // Our own insert whose link was not recorded (crash after insert): adopt it instead of duplicating.
    const ev = await getEventRow(c, ownId);
    if (ev && ev.household_id === src.household_id) {
      await c.query(`INSERT INTO calendar_links (source_id, external_event_id, event_id, direction, etag, base_fields, last_synced_local_version)
        VALUES ($1,$2,$3,'pushed',$4,$5,$6) ON CONFLICT DO NOTHING`, [src.id, item.id, ev.id, item.etag, fromGoogle(item, ev.time_zone), ev.version]);
      report.unchanged += 1;
      return;
    }
  }
  if (!link) {
    if (item.status === 'cancelled' && !item.recurringEventId) { report.skipped += 1; return; }
    if (item.recurringEventId) {
      // A one-occurrence exception (moved or cancelled instance) of a recurring series.
      const masterLink = await one(c, `SELECT * FROM calendar_links WHERE source_id=$1 AND external_event_id=$2`, [src.id, item.recurringEventId]);
      const master = masterLink?.event_id ? await getEventRow(c, masterLink.event_id) : null;
      if (!master) { report.skipped += 1; return; }
      const original = new Date(gTime(item.originalStartTime, master.time_zone));
      const overrideId = await materializeOccurrence(c, master, original);
      const remote = fromGoogle(item, master.time_zone);
      const version = await applyFieldsToEvent(c, overrideId, { ...pick(remote, ['start', 'end', 'status']), rrule: null, ...(masterLink.direction === 'pulled' ? { title: remote.title } : {}) }, changeSetId, masterLink.direction);
      const ov = (await getEventRow(c, overrideId))!;
      await c.query(`INSERT INTO calendar_links (source_id, external_event_id, external_recurring_id, external_original_start, event_id, direction, etag, base_fields, last_synced_local_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [src.id, item.id, item.recurringEventId, original, overrideId, masterLink.direction, item.etag, fromEvent(ov, masterLink.direction), version]);
      report.updated += 1;
      return;
    }
    const tz = item.start?.timeZone ?? src.owner_tz;
    const f = fromGoogle(item, tz);
    const profileId = src.default_profile_id ?? src.owner_profile_id;
    const ev = await one(c, `INSERT INTO events (household_id, type, title, start_at, end_at, time_zone, all_day, flexibility, rrule, source, created_by, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'fixed',$8,'google',$9,$10) RETURNING *`,
      [src.household_id, src.default_type, f.title, f.start, f.end, tz, !!item.start?.date, f.rrule, src.owner_profile_id, f.status]);
    await c.query(`INSERT INTO event_participants (event_id, profile_id, role) VALUES ($1,$2,'attendee')`, [ev!.id, profileId]);
    await c.query(`INSERT INTO calendar_links (source_id, external_event_id, event_id, direction, etag, base_fields, last_synced_local_version)
      VALUES ($1,$2,$3,'pulled',$4,$5,$6)`, [src.id, item.id, ev!.id, item.etag, f, ev!.version]);
    await record(c, changeSetId, 'events', ev!.id, 'insert', null, { title: f.title, start_at: f.start }, ev!.version);
    report.created += 1;
    return;
  }
  const ev = link.event_id ? await getEventRow(c, link.event_id) : null;
  if (!ev) { report.skipped += 1; return; }
  const remote = fromGoogle(item, ev.time_zone);
  const base: SyncFields = link.base_fields;
  const local = fromEvent(ev, link.direction);
  let remoteChanged = changedKeys(remote, base);
  if (link.direction === 'pushed') remoteChanged = remoteChanged.filter((k) => k !== 'title'); // discreet title is ours
  if (!remoteChanged.length) {
    await c.query(`UPDATE calendar_links SET etag=$2, updated_at=now() WHERE id=$1`, [link.id, item.etag]);
    report.unchanged += 1;
    return;
  }
  const localChanged = changedKeys(local, base);
  const clash = remoteChanged.filter((k) => localChanged.includes(k) && local[k] !== remote[k]);
  if (clash.length) {
    // Incompatible simultaneous edits: surface, do not silently pick a winner.
    await openConflict(c, src.household_id, link, ev.id, base, local, remote, item.etag);
    report.conflicts += 1;
    return;
  }
  const version = await applyFieldsToEvent(c, ev.id, pick(remote, remoteChanged), changeSetId, link.direction);
  const newBase = { ...base, ...pick(remote, remoteChanged) };
  // If the tracker also has unsent edits (to other fields), keep the link dirty so the push pass sends them.
  const pendingLocal = localChanged.some((k) => !remoteChanged.includes(k));
  await c.query(`UPDATE calendar_links SET etag=$2, base_fields=$3, last_synced_local_version=$4, updated_at=now() WHERE id=$1`, [link.id, item.etag, newBase, pendingLocal ? -1 : version]);
  await c.query(`UPDATE sync_conflicts SET status='resolved', resolution='superseded', resolved_at=now() WHERE link_id=$1 AND status='open'`, [link.id]);
  report.updated += 1;
}

async function loadSource(sourceId: string) {
  return one(getPool(), `SELECT s.*, c.household_id, c.owner_profile_id, c.provider, c.tokens_encrypted, c.id AS connection_id, p.time_zone AS owner_tz
    FROM calendar_sources s JOIN calendar_connections c ON c.id=s.connection_id JOIN profiles p ON p.id=c.owner_profile_id WHERE s.id=$1`, [sourceId]);
}

/** Pull then push one selected calendar. Safe to retry; the sync token advances only after every page is durably processed. */
export async function syncSource(sourceId: string): Promise<SyncReport> {
  const pool = getPool();
  const src = await loadSource(sourceId);
  if (!src) throw new Error('source not found');
  const report: SyncReport = { sourceId, pulled: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, pushed: 0, inserted: 0, conflicts: 0, errors: [], changeSetId: null, fullResync: false };
  if (!src.selected) return report;
  const api = apiFor(src.provider);
  const conn: ConnectionCtx = { connectionId: src.connection_id, tokensEncrypted: src.tokens_encrypted };
  const lockClient = await pool.connect();
  try {
    const got = await one(lockClient, `SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [`sync:${sourceId}`]);
    if (!got?.ok) { report.errors.push('sync already running'); return report; }
    await pool.query(`UPDATE calendar_sources SET last_checked_at=now() WHERE id=$1`, [sourceId]);
    const cs = await tx((c) => openChangeSet(c, { householdId: src.household_id, kind: 'sync', trigger: `google:${src.name}`, reason: 'Google Calendar sync' }));
    report.changeSetId = cs.id;
    try {
      let token: string | null = src.sync_token;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          let next: string | undefined;
          for await (const page of api.listChanges(conn, src.external_calendar_id, token)) {
            // Masters before instances so exceptions can find their series.
            const items = [...page.items].sort((a, b) => Number(!!a.recurringEventId) - Number(!!b.recurringEventId));
            for (const item of items) {
              report.pulled += 1;
              await tx((c) => processItem(c, src, item, report, cs.id));
            }
            if (page.nextSyncToken) next = page.nextSyncToken;
          }
          if (next) await pool.query(`UPDATE calendar_sources SET sync_token=$2 WHERE id=$1`, [sourceId, next]);
          break;
        } catch (e) {
          if (e instanceof GoogleError && e.status === 410 && attempt === 0) { token = null; report.fullResync = true; continue; }
          throw e;
        }
      }
      if (['owner', 'writer'].includes(src.access_role)) await pushSource(src, api, conn, report, cs.id);
      await pool.query(`UPDATE calendar_sources SET last_success_at=now(), last_error=NULL WHERE id=$1`, [sourceId]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      report.errors.push(msg);
      await pool.query(`UPDATE calendar_sources SET last_error=$2 WHERE id=$1`, [sourceId, msg.slice(0, 300)]);
    } finally {
      const n = await one(pool, `SELECT count(*)::int AS n FROM change_records WHERE change_set_id=$1`, [cs.id]);
      if (!n?.n) { await pool.query(`DELETE FROM change_sets WHERE id=$1`, [cs.id]); report.changeSetId = null; }
      else await pool.query(`UPDATE change_sets SET summary=$2 WHERE id=$1`, [cs.id, JSON.stringify({ created: report.created, updated: report.updated, conflicts: report.conflicts })]);
    }
  } finally {
    await lockClient.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`sync:${sourceId}`]).catch(() => {});
    lockClient.release();
  }
  // Meaningful schedule changes trigger replanning for everyone involved; a sync with no changes leaves plans alone.
  if (report.changeSetId) {
    const ids = (await many(pool, `SELECT DISTINCT entity_id FROM change_records WHERE change_set_id=$1 AND entity='events'`, [report.changeSetId])).map((r) => r.entity_id);
    try { report.replan = await afterScheduleChange(src.household_id, ids, `google:${src.name}`, 'Calendar changed in Google'); }
    catch (e) { report.errors.push(`replan: ${(e as Error).message}`); }
  }
  return report;
}

async function pushSource(src: any, api: GoogleCalendarApi, conn: ConnectionCtx, report: SyncReport, changeSetId: string) {
  const pool = getPool();
  const cal = src.external_calendar_id;
  // 1) Local edits to linked events.
  const links = await many(pool, `SELECT l.* FROM calendar_links l JOIN events e ON e.id=l.event_id WHERE l.source_id=$1 AND e.version <> l.last_synced_local_version`, [src.id]);
  for (const link of links) {
    await tx(async (c) => {
      const l = await one(c, `SELECT * FROM calendar_links WHERE id=$1 FOR UPDATE`, [link.id]);
      const open = await one(c, `SELECT 1 FROM sync_conflicts WHERE link_id=$1 AND status='open'`, [link.id]);
      const ev = (await getEventRow(c, l.event_id))!;
      const local = fromEvent(ev, l.direction);
      const diff = changedKeys(local, l.base_fields);
      if (open || !diff.length) { await c.query(`UPDATE calendar_links SET last_synced_local_version=$2 WHERE id=$1`, [l.id, open ? l.last_synced_local_version : ev.version]); return; }
      try {
        const res = await api.patch(conn, cal, l.external_event_id, toGoogle(pick(local, diff), ev.time_zone), l.etag ?? undefined);
        await c.query(`UPDATE calendar_links SET etag=$2, base_fields=$3, last_synced_local_version=$4, updated_at=now() WHERE id=$1`, [l.id, res.etag, local, ev.version]);
        report.pushed += 1;
      } catch (e) {
        if (e instanceof GoogleError && e.status === 412) {
          // Changed in Google since we last saw it: merge three-way, conflict if incompatible.
          const cur = await api.get(conn, cal, l.external_event_id);
          if (!cur) return;
          const remote = fromGoogle(cur, ev.time_zone);
          const rc = changedKeys(remote, l.base_fields).filter((k) => !(l.direction === 'pushed' && k === 'title'));
          if (rc.some((k) => diff.includes(k) && remote[k] !== local[k])) { await openConflict(c, src.household_id, l, ev.id, l.base_fields, local, remote, cur.etag); report.conflicts += 1; return; }
          const res = await api.patch(conn, cal, l.external_event_id, toGoogle(pick(local, diff), ev.time_zone), cur.etag);
          const version = rc.length ? await applyFieldsToEvent(c, ev.id, pick(remote, rc), changeSetId, l.direction) : ev.version;
          await c.query(`UPDATE calendar_links SET etag=$2, base_fields=$3, last_synced_local_version=$4 WHERE id=$1`, [l.id, res.etag, { ...local, ...pick(remote, rc) }, version]);
          report.pushed += 1;
        } else { report.errors.push(`push ${l.external_event_id}: ${(e as Error).message}`); }
      }
    });
  }
  // 2) Local one-occurrence exceptions of linked recurring series that Google does not know yet.
  const overrides = await many(pool, `SELECT o.id AS override_id, o.original_start, ml.external_event_id AS master_ext, ml.direction FROM events o
      JOIN calendar_links ml ON ml.event_id=o.series_id AND ml.source_id=$1
      WHERE NOT EXISTS (SELECT 1 FROM calendar_links l WHERE l.event_id=o.id AND l.source_id=$1)`, [src.id]);
  for (const o of overrides) {
    await tx(async (c) => {
      const ev = (await getEventRow(c, o.override_id))!;
      const local = { ...fromEvent(ev, o.direction), rrule: null };
      const extId = instanceId(o.master_ext, new Date(o.original_start));
      const res = await api.patch(conn, cal, extId, toGoogle(pick(local, ['title', 'start', 'end', 'status']), ev.time_zone));
      await c.query(`INSERT INTO calendar_links (source_id, external_event_id, external_recurring_id, external_original_start, event_id, direction, etag, base_fields, last_synced_local_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (source_id, external_event_id) DO NOTHING`, [src.id, extId, o.master_ext, o.original_start, ev.id, o.direction, res.etag, local, ev.version]);
      report.pushed += 1;
    });
  }
  // 3) Tracker events the user chose to send to this calendar.
  const fresh = await many(pool, `SELECT e.id FROM events e WHERE e.sync_destination=$1 AND e.series_id IS NULL AND e.status='confirmed'
      AND NOT EXISTS (SELECT 1 FROM calendar_links l WHERE l.event_id=e.id AND l.source_id=$1)`, [src.id]);
  for (const f of fresh) {
    await tx(async (c) => {
      const ev = (await getEventRow(c, f.id))!;
      const local = fromEvent(ev, 'pushed');
      const gid = deterministicId(ev.id);
      let res: GEvent;
      try {
        res = await api.insert(conn, cal, { id: gid, status: 'confirmed', ...toGoogle(local, ev.time_zone), extendedProperties: { private: { fhtEventId: ev.id } } } as GEvent);
      } catch (e) {
        if (!(e instanceof GoogleError && e.status === 409)) throw e;
        res = (await api.get(conn, cal, gid))!; // a previous attempt inserted it; adopt (retry-safe)
      }
      await c.query(`INSERT INTO calendar_links (source_id, external_event_id, event_id, direction, etag, base_fields, last_synced_local_version)
        VALUES ($1,$2,$3,'pushed',$4,$5,$6) ON CONFLICT (source_id, external_event_id) DO NOTHING`, [src.id, gid, ev.id, res.etag, local, ev.version]);
      report.inserted += 1;
    });
  }
}

export async function resolveConflict(conflictId: string, householdId: string, resolution: 'keep_tracker' | 'take_google') {
  const result = await tx(async (c) => {
    const cf = await one(c, `SELECT * FROM sync_conflicts WHERE id=$1 AND household_id=$2 AND status='open' FOR UPDATE`, [conflictId, householdId]);
    if (!cf) return null;
    const link = await one(c, `SELECT * FROM calendar_links WHERE id=$1 FOR UPDATE`, [cf.link_id]);
    const cs = await openChangeSet(c, { householdId, kind: 'sync', trigger: 'conflict-resolution', reason: resolution === 'take_google' ? 'Kept the Google Calendar version' : 'Kept the tracker version' });
    if (resolution === 'take_google') {
      const keys = changedKeys(cf.remote, cf.local).filter((k) => !(link.direction === 'pushed' && k === 'title'));
      const version = await applyFieldsToEvent(c, cf.event_id, pick(cf.remote, keys), cs.id, link.direction);
      await c.query(`UPDATE calendar_links SET base_fields=$2, etag=$3, last_synced_local_version=$4 WHERE id=$1`, [link.id, cf.remote, cf.remote_etag, version]);
    } else {
      // Base becomes Google's version, so the tracker's differing fields are pushed on the next pass.
      await c.query(`UPDATE calendar_links SET base_fields=$2, etag=$3, last_synced_local_version=-1 WHERE id=$1`, [link.id, cf.remote, cf.remote_etag]);
    }
    await c.query(`UPDATE sync_conflicts SET status='resolved', resolution=$2, resolved_at=now() WHERE id=$1`, [conflictId, resolution]);
    return link.source_id as string;
  });
  if (result) await syncSource(result);
  return !!result;
}
