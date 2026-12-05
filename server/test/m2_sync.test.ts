// Milestone 2 — Google sync against the FakeGoogleCalendar FIXTURE (not live Google).
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshApp, resetDb, seedHouseholds } from './helpers';
import { closePool, getPool } from '../src/db';
import { FakeGoogleCalendar, instanceId } from '../src/google';
import { setFixtureApi } from '../src/sync';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;
let g: FakeGoogleCalendar;
const WEEK = 'from=2027-03-01T00:00:00Z&to=2027-03-08T00:00:00Z';

beforeEach(async () => {
  app ??= await freshApp();
  await resetDb();
  g = new FakeGoogleCalendar();
  g.addCalendar('work@fixture', 'Work', 'owner');
  g.addCalendar('family@fixture', 'Family', 'writer');
  g.addCalendar('holidays@fixture', 'Holidays', 'reader');
  setFixtureApi(g);
  h = await seedHouseholds(app);
});
afterAll(async () => { await app?.close(); await closePool(); });

async function connect(defaults: Record<string, { profile?: string; type?: string }> = {}) {
  await h.alex.ok(h.alex.post('/api/integrations/google/fixture'));
  const info = await h.alex.ok(h.alex.get('/api/integrations/google'));
  const sources: Record<string, string> = {};
  for (const s of info.connections[0].sources) {
    sources[s.external_calendar_id] = s.id;
    const d = defaults[s.external_calendar_id];
    if (d) await h.alex.ok(h.alex.patch(`/api/calendar-sources/${s.id}`, { selected: true, defaultProfileId: d.profile ?? null, ...(d.type ? { defaultType: d.type } : {}) }));
  }
  return sources;
}
const sync = (id: string) => h.alex.ok(h.alex.post(`/api/calendar-sources/${id}/sync`));

describe('milestone 2: Google Calendar sync (fixture)', () => {
  it('moving one Friday shift in Google updates that occurrence once, keeps the series, and the conflict shows in a workouts-only view', async () => {
    const src = await connect({ 'work@fixture': { profile: h.ids.alex, type: 'work' } });
    const shiftStart = new Date('2027-03-01T15:00:00Z'); // Mon 9:00 America/Chicago
    const master = g.userCreate('work@fixture', {
      summary: 'Shift', start: { dateTime: shiftStart.toISOString(), timeZone: 'America/Chicago' },
      end: { dateTime: '2027-03-01T23:00:00Z', timeZone: 'America/Chicago' }, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'],
    });
    const r1 = await sync(src['work@fixture']);
    expect(r1).toMatchObject({ created: 1, errors: [] });

    // Flexible workout Friday evening (same-day window).
    await h.alex.ok(h.alex.post('/api/events', { type: 'workout', title: 'Evening run', start: '2027-03-05T23:30:00Z', end: '2027-03-06T00:30:00Z', flexibility: 'flexible', flexWindow: 'same_day' }));
    const before = await h.alex.ok(h.alex.get(`/api/events?${WEEK}&type=work`));
    expect(before.map((e: any) => e.start)).toEqual(['2027-03-01T15:00:00.000Z', '2027-03-03T15:00:00.000Z', '2027-03-05T15:00:00.000Z']);
    expect(await h.alex.ok(h.alex.get(`/api/conflicts?${WEEK}`))).toHaveLength(0);

    // In Google: move Friday's shift from 9-17 to 12-20 local (overlaps the run).
    g.userMoveInstance('work@fixture', master, new Date('2027-03-05T15:00:00Z'), new Date('2027-03-05T18:00:00Z'), new Date('2027-03-06T02:00:00Z'));
    const r2 = await sync(src['work@fixture']);
    expect(r2).toMatchObject({ updated: 1, created: 0, conflicts: 0, errors: [] });
    // Retry the same window (replay from scratch) and a no-op sync: no duplicates.
    await getPool().query(`UPDATE calendar_sources SET sync_token=NULL WHERE id=$1`, [src['work@fixture']]);
    await sync(src['work@fixture']);
    const r4 = await sync(src['work@fixture']);
    expect(r4.created + r4.updated).toBe(0);

    const after = await h.alex.ok(h.alex.get(`/api/events?${WEEK}&type=work`));
    expect(after.map((e: any) => e.start)).toEqual(['2027-03-01T15:00:00.000Z', '2027-03-03T15:00:00.000Z', '2027-03-05T18:00:00.000Z']);
    expect(after[2].seriesId).toBe(after[0].eventId); // still part of the series
    const n = await getPool().query(`SELECT count(*)::int AS n FROM events WHERE title='Shift'`);
    expect(n.rows[0].n).toBe(2); // master + one exception, nothing duplicated

    // Workouts-only view: the shift itself is filtered out, but the conflict is still reported.
    const workoutsOnly = await h.alex.ok(h.alex.get(`/api/events?${WEEK}&type=workout`));
    expect(workoutsOnly.map((e: any) => e.title)).toEqual(['Evening run']);
    const conflicts = await h.alex.ok(h.alex.get(`/api/conflicts?${WEEK}`));
    expect(conflicts).toHaveLength(1);
    expect([conflicts[0].a.title, conflicts[0].b.title].sort()).toEqual(['Evening run', 'Shift']);
  });

  it('pushes only scheduling fields with a discreet title; retries and echoes do not duplicate or loop', async () => {
    const src = await connect({ 'family@fixture': { profile: h.ids.alex } });
    const { eventId, visitId } = await h.alex.ok(h.alex.post('/api/events', {
      type: 'appointment', title: 'Dermatology — eczema flare', subjectProfileId: h.ids.casey, participantIds: [h.ids.alex],
      start: '2027-03-04T16:00:00Z', end: '2027-03-04T16:30:00Z', location: 'Skin clinic, 4th floor', notes: 'Bring cream tube',
      syncDestination: src['family@fixture'], externalTitle: 'Out with Casey',
    }));
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'diagnosis', body: 'Atopic dermatitis' }));
    const r1 = await sync(src['family@fixture']);
    expect(r1.inserted).toBe(1);
    const remote = g.peek('family@fixture');
    expect(remote).toHaveLength(1);
    expect(remote[0].summary).toBe('Out with Casey');
    const serialized = JSON.stringify(remote[0]);
    for (const secret of ['eczema', 'Dermatology', 'Skin clinic', 'cream', 'dermatitis']) expect(serialized).not.toContain(secret);

    const v0 = (await getPool().query(`SELECT version FROM events WHERE id=$1`, [eventId])).rows[0].version;
    const r2 = await sync(src['family@fixture']); // pulls our own echo
    expect(r2).toMatchObject({ inserted: 0, pushed: 0, updated: 0, created: 0 });
    expect((await getPool().query(`SELECT version FROM events WHERE id=$1`, [eventId])).rows[0].version).toBe(v0);

    // Crash after insert but before the link was stored: the retry adopts the remote event (no duplicate).
    await getPool().query(`DELETE FROM calendar_links WHERE event_id=$1`, [eventId]);
    await getPool().query(`UPDATE calendar_sources SET sync_token=NULL WHERE id=$1`, [src['family@fixture']]);
    await sync(src['family@fixture']);
    expect(g.peek('family@fixture')).toHaveLength(1);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM events WHERE household_id=(SELECT household_id FROM events WHERE id=$1)`, [eventId])).rows[0].n).toBe(1);

    // Local reschedule is pushed; the tracker title never replaces the discreet title.
    await h.alex.ok(h.alex.patch(`/api/events/${eventId}`, { start: '2027-03-04T18:00:00Z' }));
    expect((await sync(src['family@fixture'])).pushed).toBe(1);
    expect(g.peek('family@fixture')[0]).toMatchObject({ summary: 'Out with Casey', start: { dateTime: '2027-03-04T18:00:00.000Z' }, end: { dateTime: '2027-03-04T18:30:00.000Z' } });
  });

  it('rescheduling and cancelling in Google update the tracker and preserve the visit', async () => {
    const src = await connect({ 'family@fixture': { profile: h.ids.alex } });
    const { eventId, visitId } = await h.alex.ok(h.alex.post('/api/events', {
      type: 'appointment', title: 'Ortho consult', subjectProfileId: h.ids.casey, start: '2027-03-02T16:00:00Z', end: '2027-03-02T17:00:00Z', syncDestination: src['family@fixture'],
    }));
    await sync(src['family@fixture']);
    const gid = g.peek('family@fixture')[0].id;
    g.userEdit('family@fixture', gid, { start: { dateTime: '2027-03-09T16:00:00Z' }, end: { dateTime: '2027-03-09T17:00:00Z' } });
    expect((await sync(src['family@fixture'])).updated).toBe(1);
    const v = await h.alex.ok(h.alex.get(`/api/visits/${visitId}`));
    expect(v.scheduledStart).toBe('2027-03-09T16:00:00.000Z');
    g.userCancel('family@fixture', gid);
    await sync(src['family@fixture']);
    const ev = await h.alex.ok(h.alex.get(`/api/events/${eventId}`));
    expect(ev.status).toBe('cancelled');
    const v2 = await h.alex.ok(h.alex.get(`/api/visits/${visitId}`));
    expect(v2).toMatchObject({ id: visitId, status: 'cancelled' });
  });

  it('surfaces incompatible simultaneous edits as a conflict, merges compatible ones, and resolves on request', async () => {
    const src = await connect({ 'work@fixture': { profile: h.ids.alex, type: 'work' } });
    const gid = g.userCreate('work@fixture', { summary: 'Inventory', start: { dateTime: '2027-03-02T14:00:00Z' }, end: { dateTime: '2027-03-02T18:00:00Z' } });
    await sync(src['work@fixture']);
    const [ev] = await h.alex.ok(h.alex.get(`/api/events?${WEEK}`));

    // Compatible: tracker renames, Google moves -> both kept.
    await h.alex.ok(h.alex.patch(`/api/events/${ev.id}`, { title: 'Inventory count' }));
    g.userEdit('work@fixture', gid, { start: { dateTime: '2027-03-02T15:00:00Z' }, end: { dateTime: '2027-03-02T19:00:00Z' } });
    const r = await sync(src['work@fixture']);
    expect(r).toMatchObject({ conflicts: 0, updated: 1, pushed: 1 });
    expect(g.peek('work@fixture')[0]).toMatchObject({ summary: 'Inventory count', start: { dateTime: '2027-03-02T15:00:00Z' } });

    // Incompatible: both move the start differently.
    await h.alex.ok(h.alex.patch(`/api/events/${ev.id}`, { start: '2027-03-02T13:00:00Z' }));
    g.userEdit('work@fixture', gid, { start: { dateTime: '2027-03-02T20:00:00Z' }, end: { dateTime: '2027-03-03T00:00:00Z' } });
    expect((await sync(src['work@fixture'])).conflicts).toBe(1);
    const open = await h.alex.ok(h.alex.get('/api/sync-conflicts'));
    expect(open).toHaveLength(1);
    expect(open[0].local.start).toBe('2027-03-02T13:00:00.000Z');
    expect(open[0].remote.start).toBe('2027-03-02T20:00:00.000Z');
    // Neither side was overwritten while unresolved.
    expect((await h.alex.ok(h.alex.get(`/api/events/${ev.id}`))).start).toBe('2027-03-02T13:00:00.000Z');
    expect(g.peek('work@fixture')[0].start?.dateTime).toBe('2027-03-02T20:00:00Z');

    await h.alex.ok(h.alex.post(`/api/sync-conflicts/${open[0].id}/resolve`, { resolution: 'keep_tracker' }));
    expect(g.peek('work@fixture')[0].start?.dateTime).toBe('2027-03-02T13:00:00.000Z');
    expect(await h.alex.ok(h.alex.get('/api/sync-conflicts'))).toHaveLength(0);
  });

  it('a disconnect mid-sync does not advance the checkpoint; the retry yields one set of events', async () => {
    const src = await connect({ 'work@fixture': { profile: h.ids.alex, type: 'work' } });
    for (let i = 0; i < 5; i++) g.userCreate('work@fixture', { summary: `Shift ${i}`, start: { dateTime: `2027-03-0${i + 1}T14:00:00Z` }, end: { dateTime: `2027-03-0${i + 1}T22:00:00Z` } });
    g.pageSize = 2; g.failAfterPages = 1;
    const r1 = await sync(src['work@fixture']);
    expect(r1.errors[0]).toMatch(/simulated network failure/);
    const s1 = (await h.alex.ok(h.alex.get('/api/integrations/google'))).connections[0].sources.find((s: any) => s.id === src['work@fixture']);
    expect(s1.last_error).toMatch(/simulated/);
    expect((await getPool().query(`SELECT sync_token FROM calendar_sources WHERE id=$1`, [src['work@fixture']])).rows[0].sync_token).toBeNull();
    const r2 = await sync(src['work@fixture']);
    expect(r2.errors).toEqual([]);
    expect(r2.created).toBe(3);
    expect(await h.alex.ok(h.alex.get(`/api/events?${WEEK}`))).toHaveLength(5);
  });

  it('syncs only selected calendars, never writes to read-only ones, and keeps connections owner-bound', async () => {
    const src = await connect({ 'holidays@fixture': { profile: h.ids.alex } });
    g.userCreate('work@fixture', { summary: 'Not selected', start: { dateTime: '2027-03-02T14:00:00Z' }, end: { dateTime: '2027-03-02T15:00:00Z' } });
    g.userCreate('holidays@fixture', { summary: 'Holiday', start: { date: '2027-03-03' }, end: { date: '2027-03-04' } });
    expect((await sync(src['work@fixture'])).pulled).toBe(0);
    await sync(src['holidays@fixture']);
    const evs = await h.alex.ok(h.alex.get(`/api/events?${WEEK}`));
    expect(evs.map((e: any) => e.title)).toEqual(['Holiday']);
    await h.alex.ok(h.alex.patch(`/api/events/${evs[0].id}`, { title: 'Holiday (local note)' }));
    const r = await sync(src['holidays@fixture']);
    expect(r.pushed).toBe(0);
    expect(g.calls.filter((c) => c.startsWith('patch') || c.startsWith('insert'))).toEqual([]);
    // Read-only calendars cannot be chosen as destinations.
    expect((await h.alex.post('/api/events', { type: 'other', title: 'x', start: '2027-03-02T10:00:00Z', end: '2027-03-02T11:00:00Z', syncDestination: src['holidays@fixture'] })).status).toBe(400);
    // Other members (even in the same household) cannot drive Alex's connection.
    expect((await h.blake.post(`/api/calendar-sources/${src['holidays@fixture']}/sync`)).status).toBe(404);
    expect((await h.morgan.patch(`/api/calendar-sources/${src['holidays@fixture']}`, { selected: false })).status).toBe(404);
    expect((await h.blake.ok(h.blake.get('/api/integrations/google'))).connections).toHaveLength(0);
  });

  it('local edit of one occurrence of a Google series is pushed as an instance exception', async () => {
    const src = await connect({ 'work@fixture': { profile: h.ids.alex, type: 'work' } });
    const master = g.userCreate('work@fixture', { summary: 'Standup', start: { dateTime: '2027-03-01T15:00:00Z', timeZone: 'America/Chicago' }, end: { dateTime: '2027-03-01T15:15:00Z', timeZone: 'America/Chicago' }, recurrence: ['RRULE:FREQ=DAILY;COUNT=5'] });
    await sync(src['work@fixture']);
    const evs = await h.alex.ok(h.alex.get(`/api/events?${WEEK}`));
    expect(evs).toHaveLength(5);
    await h.alex.ok(h.alex.patch(`/api/events/${encodeURIComponent(evs[2].id)}`, { start: '2027-03-03T16:00:00Z', scope: 'occurrence' }));
    expect((await sync(src['work@fixture'])).pushed).toBe(1);
    const inst = g.peek('work@fixture').find((e) => e.id === instanceId(master, new Date('2027-03-03T15:00:00Z')));
    expect(inst?.start?.dateTime).toBe('2027-03-03T16:00:00.000Z');
    const r = await sync(src['work@fixture']); // echo of the instance is a no-op
    expect(r.updated + r.created + r.conflicts).toBe(0);
    expect(await h.alex.ok(h.alex.get(`/api/events?${WEEK}`))).toHaveLength(5);
  });
});
