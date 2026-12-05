import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshApp, resetDb, seedHouseholds, multipartBody, Client } from './helpers';
import { closePool } from '../src/db';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;

const WEEK = { from: '2027-03-01T00:00:00Z', to: '2027-03-08T00:00:00Z' };
const q = (o: Record<string, string | string[]>) =>
  new URLSearchParams(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v])).toString();

beforeEach(async () => {
  app ??= await freshApp();
  await resetDb();
  h = await seedHouseholds(app);
});
afterAll(async () => { await app?.close(); await closePool(); });

async function scheduleCaseyVisit(by: Client = h.alex, attendees = [h.ids.alex]) {
  return by.ok(by.post('/api/events', {
    type: 'appointment', title: 'Pediatric checkup', start: '2027-03-03T15:00:00Z', end: '2027-03-03T15:45:00Z',
    subjectProfileId: h.ids.casey, participantIds: attendees,
    visit: { provider: 'Dr. Imani Vance (fictional)', specialty: 'Pediatrics', location: 'Maple Clinic' },
  }));
}

describe('milestone 1: sign-in to saved appointment', () => {
  it('admin creates managed profile, schedules a visit, finds it via Person+Type filters, adds a question that survives reload', async () => {
    const { eventId, visitId } = await scheduleCaseyVisit();
    expect(visitId).toBeTruthy();

    const found = await h.alex.ok(h.alex.get(`/api/events?${q({ ...WEEK, person: [h.ids.casey], type: ['appointment'] })}`));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: eventId, flexibility: 'fixed', visitId, subjectProfileId: h.ids.casey });

    // Wrong type filter excludes it.
    expect(await h.alex.ok(h.alex.get(`/api/events?${q({ ...WEEK, person: [h.ids.casey], type: ['workout'] })}`))).toHaveLength(0);

    const visit = await h.alex.ok(h.alex.get(`/api/visits/${visitId}`));
    expect(visit).toMatchObject({ provider: 'Dr. Imani Vance (fictional)', subjectProfileId: h.ids.casey });
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'question', body: 'Is the rash related to the new soap?' }));

    // "Reload": a brand-new server instance and a fresh sign-in read the persisted question.
    const app2 = await freshApp();
    const again = new Client(app2);
    await again.ok(again.post('/api/auth/login', { email: 'alex@rivera.test', password: 'correct-horse-battery' }));
    const reloaded = await again.ok(again.get(`/api/visits/${visitId}`));
    expect(reloaded.items).toEqual([expect.objectContaining({ kind: 'question', body: 'Is the rash related to the new soap?', origin: 'family', status: 'open' })]);
    await app2.close();
  });

  it('person filter: any selected person AND any selected type; shared event shown once; empty filter = all permitted', async () => {
    await scheduleCaseyVisit();
    await h.alex.ok(h.alex.post('/api/events', { type: 'work', title: 'Shift', start: '2027-03-05T14:00:00Z', end: '2027-03-05T22:00:00Z' }));
    await h.alex.ok(h.alex.post('/api/events', { type: 'workout', title: 'Family hike', start: '2027-03-06T15:00:00Z', end: '2027-03-06T17:00:00Z', participantIds: [h.ids.alex, h.ids.casey, h.ids.blake] }));

    const all = await h.alex.ok(h.alex.get(`/api/events?${q(WEEK)}`));
    expect(all.map((e: any) => e.title).sort()).toEqual(['Family hike', 'Pediatric checkup', 'Shift']);

    const both = await h.alex.ok(h.alex.get(`/api/events?${q({ ...WEEK, person: [h.ids.alex, h.ids.casey] })}`));
    expect(both.filter((e: any) => e.title === 'Family hike')).toHaveLength(1); // shared event once

    const caseyAny = await h.alex.ok(h.alex.get(`/api/events?${q({ ...WEEK, person: [h.ids.casey], type: ['appointment', 'workout'] })}`));
    expect(caseyAny.map((e: any) => e.title).sort()).toEqual(['Family hike', 'Pediatric checkup']);
    const caseyWork = await h.alex.ok(h.alex.get(`/api/events?${q({ ...WEEK, person: [h.ids.casey], type: ['work'] })}`));
    expect(caseyWork).toHaveLength(0);
  });
});

describe('milestone 1: access boundary', () => {
  it('another household cannot reach records by direct URL, filter, search, export, or attachment download', async () => {
    const { eventId, visitId } = await scheduleCaseyVisit();
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'diagnosis', body: 'Contact dermatitis' }));
    const mp = multipartBody('file', 'lab.pdf', 'application/pdf', Buffer.from('%PDF-1.4 fictional lab result'));
    const att = await app.inject({ method: 'POST', url: `/api/visits/${visitId}/attachments`, headers: { cookie: h.alex.cookie, 'x-fht-csrf': '1', ...mp.headers }, payload: mp.payload });
    expect(att.statusCode).toBe(200);
    const attId = att.json().id;

    const m = h.morgan;
    expect((await m.get(`/api/events/${eventId}`)).status).toBe(404);
    expect((await m.get(`/api/visits/${visitId}`)).status).toBe(404);
    expect((await m.get(`/api/attachments/${attId}`)).status).toBe(404);
    expect((await m.get(`/api/profiles/${h.ids.casey}/visits`)).status).toBe(404);
    expect((await m.post(`/api/visits/${visitId}/items`, { kind: 'note', body: 'x' })).status).toBe(404);
    expect((await m.patch(`/api/events/${eventId}`, { title: 'hijacked' })).status).toBe(404);
    expect(await m.ok(m.get(`/api/events?${q({ ...WEEK, person: [h.ids.casey] })}`))).toHaveLength(0);
    const search = await m.ok(m.get(`/api/search?q=dermatitis`));
    expect(search.visitItems).toHaveLength(0);
    expect((await m.ok(m.get(`/api/search?q=Pediatric`))).events).toHaveLength(0);
    const csv = await m.get(`/api/export/calendar.csv?${q(WEEK)}`);
    expect(csv.body).not.toContain('Pediatric');
    const exp = await m.ok(m.get(`/api/export/visits.json?person=${h.ids.casey}`));
    expect(exp.visits).toHaveLength(0);
    expect(await m.ok(m.get(`/api/availability?${q({ ...WEEK, person: [h.ids.casey] })}`))).toEqual({ [h.ids.casey]: null });
    // Unauthenticated requests are rejected outright.
    expect((await new Client(app).get(`/api/attachments/${attId}`)).status).toBe(401);
    // The owner can download the original bytes.
    const dl = await h.alex.get(`/api/attachments/${attId}`);
    expect(dl.status).toBe(200);
    expect(dl.body).toBe('%PDF-1.4 fictional lab result');
  });

  it('a member sees only what grants allow, including direct attachment requests', async () => {
    const { eventId, visitId } = await scheduleCaseyVisit(h.alex, []); // Blake not attending
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Hydrocortisone 1% cream twice daily' }));
    const mp = multipartBody('file', 'note.pdf', 'application/pdf', Buffer.from('%PDF fictional'));
    const attId = (await app.inject({ method: 'POST', url: `/api/visits/${visitId}/attachments`, headers: { cookie: h.alex.cookie, 'x-fht-csrf': '1', ...mp.headers }, payload: mp.payload })).json().id;
    const b = h.blake;

    // No grants: nothing about Casey.
    expect(await b.ok(b.get(`/api/events?${q(WEEK)}`))).toHaveLength(0);
    expect((await b.get(`/api/events/${eventId}`)).status).toBe(404);
    expect((await b.get(`/api/attachments/${attId}`)).status).toBe(404);

    // Calendar view only: the event, but not the clinical visit or its attachment.
    await h.alex.ok(h.alex.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'calendar', level: 'view' }));
    const ev = await b.ok(b.get(`/api/events?${q(WEEK)}`));
    expect(ev).toHaveLength(1);
    expect(ev[0].visitId).toBeNull();
    expect(ev[0].canEdit).toBe(false);
    expect((await b.get(`/api/visits/${visitId}`)).status).toBe(404);
    expect((await b.get(`/api/attachments/${attId}`)).status).toBe(404);
    expect((await b.patch(`/api/events/${eventId}`, { title: 'x' })).status).toBe(404);
    expect((await b.ok(b.get('/api/search?q=Hydrocortisone'))).visitItems).toHaveLength(0);

    // Visits view: can read the visit and download, but cannot add items (edit).
    await h.alex.ok(h.alex.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'visits', level: 'view' }));
    expect((await b.get(`/api/visits/${visitId}`)).status).toBe(200);
    expect((await b.get(`/api/attachments/${attId}`)).status).toBe(200);
    expect((await b.post(`/api/visits/${visitId}/items`, { kind: 'question', body: 'q' })).status).toBe(404);
    expect((await b.ok(b.get(`/api/export/visits.json`))).visits.map((v: any) => v.id)).toContain(visitId);

    // Revoking removes access again.
    await h.alex.ok(h.alex.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'visits', level: null }));
    expect((await b.get(`/api/attachments/${attId}`)).status).toBe(404);
    // A member cannot grant themselves access to someone else.
    expect((await b.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'visits', level: 'edit' })).status).toBe(403);
  });

  it('an accompanying parent sees the event, but the child prescription stays out of the parent clinical history', async () => {
    const { eventId, visitId } = await scheduleCaseyVisit(h.alex, [h.ids.blake]);
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Amoxicillin 250mg' }));
    const b = h.blake;
    const ev = await b.ok(b.get(`/api/events?${q(WEEK)}`));
    expect(ev.map((e: any) => e.id)).toEqual([eventId]);
    expect(ev[0].visitId).toBeNull();
    const hist = await b.ok(b.get(`/api/profiles/${h.ids.blake}/visits`));
    expect(JSON.stringify(hist)).not.toContain('Amoxicillin');
    expect((await b.get(`/api/visits/${visitId}`)).status).toBe(404);
    // The child's history (seen by the admin) has it.
    expect(JSON.stringify(await h.alex.ok(h.alex.get(`/api/profiles/${h.ids.casey}/visits`)))).toContain('Amoxicillin');
  });

  it('availability exposes only opaque busy blocks for events the viewer cannot see', async () => {
    await h.alex.ok(h.alex.post('/api/events', { type: 'appointment', title: 'Therapy session', subjectProfileId: h.ids.alex, start: '2027-03-02T16:00:00Z', end: '2027-03-02T17:00:00Z' }));
    const b = h.blake;
    expect(await b.ok(b.get(`/api/availability?${q({ ...WEEK, person: [h.ids.alex] })}`))).toEqual({ [h.ids.alex]: null });
    await h.alex.ok(h.alex.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.alex, category: 'availability', level: 'view' }));
    const av = await b.ok(b.get(`/api/availability?${q({ ...WEEK, person: [h.ids.alex] })}`));
    expect(av[h.ids.alex]).toEqual([{ start: '2027-03-02T16:00:00.000Z', end: '2027-03-02T17:00:00.000Z', busy: true }]);
    expect(await b.ok(b.get(`/api/events?${q(WEEK)}`))).toHaveLength(0);
  });

  it('medication reminder titles are redacted without medication access', async () => {
    await h.alex.ok(h.alex.post('/api/events', { type: 'medication', title: 'Cetirizine 5mg', subjectProfileId: h.ids.casey, start: '2027-03-02T13:00:00Z', end: '2027-03-02T13:05:00Z' }));
    await h.alex.ok(h.alex.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'calendar', level: 'view' }));
    const ev = await h.blake.ok(h.blake.get(`/api/events?${q(WEEK)}`));
    expect(ev[0].title).toBe('Medication reminder');
    expect((await h.blake.ok(h.blake.get('/api/search?q=Cetirizine'))).events).toHaveLength(0);
  });

  it('cancelling the calendar event preserves the linked visit', async () => {
    const { eventId, visitId } = await scheduleCaseyVisit();
    await h.alex.ok(h.alex.post(`/api/visits/${visitId}/items`, { kind: 'question', body: 'Keep me' }));
    await h.alex.ok(h.alex.patch(`/api/events/${eventId}`, { status: 'cancelled' }));
    expect(await h.alex.ok(h.alex.get(`/api/events?${q(WEEK)}`))).toHaveLength(0);
    const v = await h.alex.ok(h.alex.get(`/api/visits/${visitId}`));
    expect(v.status).toBe('cancelled');
    expect(v.items[0].body).toBe('Keep me');
  });

  it('rejects cookie-authenticated writes without the CSRF header and stale edits', async () => {
    const { eventId } = await scheduleCaseyVisit();
    const r = await app.inject({ method: 'PATCH', url: `/api/events/${eventId}`, headers: { cookie: h.alex.cookie }, payload: { title: 'x' } });
    expect(r.statusCode).toBe(403);
    expect((await h.alex.patch(`/api/events/${eventId}`, { title: 'Renamed', expectedVersion: 1 })).status).toBe(200);
    expect((await h.alex.patch(`/api/events/${eventId}`, { title: 'Stale', expectedVersion: 1 })).status).toBe(409);
  });
});
