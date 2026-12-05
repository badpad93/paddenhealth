// Milestone 6 — full visit flow (Google FIXTURE reschedule, late result upload, follow-up, history) and medications.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshApp, multipartBody, resetDb, seedHouseholds } from './helpers';
import { closePool, getPool } from '../src/db';
import { FakeGoogleCalendar } from '../src/google';
import { setFixtureApi } from '../src/sync';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;
let g: FakeGoogleCalendar;
beforeEach(async () => {
  app ??= await freshApp();
  await resetDb();
  g = new FakeGoogleCalendar();
  g.addCalendar('family@fixture', 'Family', 'writer');
  setFixtureApi(g);
  h = await seedHouseholds(app);
});
afterAll(async () => { await app?.close(); await closePool(); });

async function upload(cookie: string, visitId: string, name: string, body: string, itemId?: string) {
  const mp = multipartBody('file', name, 'application/pdf', Buffer.from(body));
  return app.inject({ method: 'POST', url: `/api/visits/${visitId}/attachments${itemId ? `?itemId=${itemId}` : ''}`, headers: { cookie, 'x-fht-csrf': '1', ...mp.headers }, payload: mp.payload });
}

describe('milestone 6: full visit flow', () => {
  it('reschedule in Google, attach a result days later, create a follow-up, find the original from the patient history', async () => {
    const a = h.alex;
    await a.ok(a.post('/api/integrations/google/fixture'));
    const src = (await a.ok(a.get('/api/integrations/google'))).connections[0].sources[0].id;
    await a.ok(a.patch(`/api/calendar-sources/${src}`, { selected: true, defaultProfileId: h.ids.alex }));
    const sync = () => a.ok(a.post(`/api/calendar-sources/${src}/sync`));

    // Casey's visit; Alex goes along as a participant.
    const { eventId, visitId } = await a.ok(a.post('/api/events', { type: 'appointment', title: 'Allergist — hives', subjectProfileId: h.ids.casey, participantIds: [h.ids.alex],
      start: '2027-04-06T15:00:00Z', end: '2027-04-06T15:45:00Z', syncDestination: src, externalTitle: 'Appointment', visit: { provider: 'Dr. Imani Hale (fictional)', specialty: 'Allergy' } }));
    await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'question', body: 'Is the rash food-related?' }));
    expect((await sync()).inserted).toBe(1);

    // Rescheduled in Google by the clinic's phone call.
    const gid = g.peek('family@fixture')[0].id;
    g.userEdit('family@fixture', gid, { start: { dateTime: '2027-04-08T19:00:00Z' }, end: { dateTime: '2027-04-08T19:45:00Z' } });
    expect(await sync()).toMatchObject({ updated: 1, created: 0, conflicts: 0 });
    let v = await a.ok(a.get(`/api/visits/${visitId}`));
    expect(v.scheduledStart).toBe('2027-04-08T19:00:00.000Z');
    expect(v.event).toMatchObject({ id: eventId, title: 'Allergist — hives', status: 'confirmed' }); // Google's discreet title never replaces ours
    expect(v.items.map((i: any) => i.body)).toEqual(['Is the rash food-related?']);
    expect((await a.ok(a.get('/api/events?from=2027-04-01T00:00:00Z&to=2027-04-15T00:00:00Z&type=appointment'))).length).toBe(1);

    // At the visit: diagnosis, instructions, a prescription proposal and a pending lab order.
    await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'diagnosis', body: 'Chronic urticaria' }));
    await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'instruction', body: 'Daily antihistamine; avoid known triggers' }));
    const rx = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Cetirizine 5 mg once daily at bedtime', data: { name: 'Cetirizine', strength: '5 mg', dose: '1 tablet', times: ['20:00'] } }));
    expect(rx).toMatchObject({ status: 'proposed', origin: 'clinician' });
    const order = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'order', body: 'Allergy panel blood test' }));
    await a.ok(a.post(`/api/visits/${visitId}/tasks`, { title: 'Book blood draw', ownerProfileId: h.ids.alex, dueDate: '2027-04-12' }));
    await a.ok(a.patch(`/api/visits/${visitId}`, { status: 'completed' }));
    // The prescription is not on the medication list until a person confirms it.
    expect(await a.ok(a.get(`/api/profiles/${h.ids.casey}/medications`))).toEqual([]);
    expect((await a.patch(`/api/visit-items/${rx.id}`, { status: 'applied' })).status).toBe(400);

    // Days later the result arrives: a result item with the original PDF attached to it.
    const result = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'result', body: 'Allergy panel: no food IgE elevated', data: { orderItemId: order.id, receivedOn: '2027-04-15' } }));
    const up = await upload(a.cookie!, visitId, 'allergy-panel.pdf', '%PDF-1.4 fictional allergy panel', result.id);
    expect(up.statusCode).toBe(200);
    expect(up.json().visit_item_id).toBe(result.id);
    const wrongVisit = await a.ok(a.post('/api/events', { type: 'appointment', title: 'Dentist', subjectProfileId: h.ids.casey, start: '2027-05-01T15:00:00Z', end: '2027-05-01T15:30:00Z' }));
    expect((await upload(a.cookie!, wrongVisit.visitId, 'x.pdf', '%PDF x', result.id)).statusCode).toBe(400);

    // Follow-up booked from the visit.
    const fu = await a.ok(a.post('/api/events', { type: 'appointment', title: 'Allergist follow-up', subjectProfileId: h.ids.casey, participantIds: [h.ids.alex],
      start: '2027-05-20T15:00:00Z', end: '2027-05-20T15:30:00Z', visit: { provider: 'Dr. Imani Hale (fictional)', specialty: 'Allergy', followUpOf: visitId } }));
    const fuVisit = await a.ok(a.get(`/api/visits/${fu.visitId}`));
    expect(fuVisit.followUpOf.id).toBe(visitId);
    // A follow-up must be for the same patient.
    expect((await a.post('/api/events', { type: 'appointment', title: 'x', subjectProfileId: h.ids.alex, start: '2027-05-21T15:00:00Z', end: '2027-05-21T15:30:00Z', visit: { followUpOf: visitId } })).status).toBe(400);

    // From Casey's history, find the original visit, everything recorded there, and the result file.
    const hist = await a.ok(a.get(`/api/profiles/${h.ids.casey}/visits`));
    const orig = hist.find((x: any) => x.id === fuVisit.followUpOf.id);
    expect(orig.clinical.map((c: any) => c.kind)).toEqual(['diagnosis', 'instruction', 'prescription', 'result']);
    v = await a.ok(a.get(`/api/visits/${orig.id}`));
    expect(v.followUps.map((f: any) => f.id)).toEqual([fu.visitId]);
    expect(v.attachments).toHaveLength(1);
    const dl = await a.get(`/api/attachments/${v.attachments[0].id}`);
    expect(dl.body).toBe('%PDF-1.4 fictional allergy panel');
    // Alex went along but this is not Alex's clinical history.
    expect(await a.ok(a.get(`/api/profiles/${h.ids.alex}/visits`))).toEqual([]);

    // Cancelling the follow-up in Google... (it was not synced) — cancel the original's event instead: the visit and its records stay.
    g.userCancel('family@fixture', gid);
    await sync();
    v = await a.ok(a.get(`/api/visits/${visitId}`));
    expect(v.items).toHaveLength(6);
    expect(v.attachments).toHaveLength(1);

    // Boundaries: Blake (no grants) and the other household cannot reach any of it.
    for (const c of [h.blake, h.morgan]) {
      expect((await c.get(`/api/visits/${visitId}`)).status).toBe(404);
      expect((await c.get(`/api/attachments/${v.attachments[0].id}`)).status).toBe(404);
      expect((await c.post(`/api/visit-items/${rx.id}/apply`, { action: 'start', name: 'x' })).status).toBe(404);
    }
  });
});

describe('milestone 6: medications', () => {
  async function visitWithRx() {
    const a = h.alex;
    const { visitId } = await a.ok(a.post('/api/events', { type: 'appointment', title: 'Pediatrics', subjectProfileId: h.ids.casey, start: '2027-03-01T15:00:00Z', end: '2027-03-01T15:30:00Z', visit: { provider: 'Dr. Lee (fictional)' } }));
    const rx = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Amoxicillin 250 mg twice daily for 10 days' }));
    return { visitId, rx };
  }

  it('applies a prescription only on confirmation, safely on retry, with reminders and history linked to the visit', async () => {
    const a = h.alex;
    const { visitId, rx } = await visitWithRx();
    const body = { action: 'start', name: 'Amoxicillin', strength: '250 mg', form: 'suspension', supplyDays: 10, refillsRemaining: 0,
      schedule: { effectiveFrom: '2027-03-01', dose: '5 mL', times: ['08:00', '20:00'] } };
    const r1 = await a.ok(a.post(`/api/visit-items/${rx.id}/apply`, body));
    const r2 = await a.ok(a.post(`/api/visit-items/${rx.id}/apply`, body)); // retry
    expect(r2).toEqual({ alreadyApplied: true, medicationId: r1.medicationId });
    const list = await a.ok(a.get(`/api/profiles/${h.ids.casey}/medications`));
    expect(list).toHaveLength(1);
    const med = await a.ok(a.get(`/api/medications/${r1.medicationId}`));
    expect(med).toMatchObject({ name: 'Amoxicillin', prescriber: 'Dr. Lee (fictional)', instructions: 'Amoxicillin 250 mg twice daily for 10 days', sourceVisitId: visitId });
    expect(med.history.map((x: any) => [x.kind, x.visit_id])).toEqual([['prescription_applied', visitId]]);
    const item = (await a.ok(a.get(`/api/visits/${visitId}`))).items.find((i: any) => i.id === rx.id);
    expect(item.status).toBe('applied');

    // Reminders: two fixed daily medication events at 08:00 and 20:00 Chicago time.
    const day = await a.ok(a.get('/api/events?from=2027-03-02T06:00:00Z&to=2027-03-03T06:00:00Z&type=medication'));
    expect(day.map((e: any) => [e.title, e.start, e.flexibility])).toEqual([
      ['Amoxicillin 250 mg — 5 mL', '2027-03-02T14:00:00.000Z', 'fixed'], ['Amoxicillin 250 mg — 5 mL', '2027-03-03T02:00:00.000Z', 'fixed']]);

    // Blake with calendar (not medications) access sees only a generic reminder; search and export reveal nothing.
    await a.ok(a.put('/api/grants', { granteeProfileId: h.ids.blake, subjectProfileId: h.ids.casey, category: 'calendar', level: 'view' }));
    const bday = await h.blake.ok(h.blake.get('/api/events?from=2027-03-02T06:00:00Z&to=2027-03-03T06:00:00Z&type=medication'));
    expect(bday.map((e: any) => e.title)).toEqual(['Medication reminder', 'Medication reminder']);
    expect((await h.blake.get(`/api/medications/${r1.medicationId}`)).status).toBe(404);
    expect((await h.blake.get(`/api/profiles/${h.ids.casey}/medications`)).status).toBe(404);
    expect((await h.blake.ok(h.blake.get('/api/search?q=Amox'))).medications).toEqual([]);
    expect((await h.blake.ok(h.blake.get('/api/export/medications.json'))).medications).toEqual([]);
    expect((await h.blake.get('/api/export/calendar.csv?from=2027-03-02T00:00:00Z&to=2027-03-04T00:00:00Z')).body).not.toContain('Amox');
    expect((await h.morgan.get(`/api/medications/${r1.medicationId}`)).status).toBe(404);
  });

  it('schedule revisions are effective-dated, keep earlier reminders, and stop/refill are recorded', async () => {
    const a = h.alex;
    const med = await a.ok(a.post('/api/medications', { profileId: h.ids.alex, name: 'Lisinopril', strength: '10 mg', supplyDays: 30, refillsRemaining: 3,
      schedule: { effectiveFrom: '2027-03-01', dose: '1 tablet', times: ['08:00'] } }));
    await a.ok(a.post(`/api/medications/${med.id}/schedules`, { effectiveFrom: '2027-03-10', dose: '2 tablets', times: ['08:00'], reason: 'Dose increased by clinician' }));
    // A revision cannot start on or before the current one.
    expect((await a.post(`/api/medications/${med.id}/schedules`, { effectiveFrom: '2027-03-10', dose: '3 tablets', times: ['08:00'] })).status).toBe(409);
    const m = await a.ok(a.get(`/api/medications/${med.id}`));
    expect(m.schedules.map((s: any) => [s.effective_from, s.effective_to, s.dose])).toEqual([['2027-03-01', '2027-03-09', '1 tablet'], ['2027-03-10', null, '2 tablets']]);
    const rem = await a.ok(a.get('/api/events?from=2027-03-08T00:00:00Z&to=2027-03-12T00:00:00Z&type=medication'));
    expect(rem.map((e: any) => `${e.start.slice(0, 10)} ${e.title.split('— ')[1]}`)).toEqual(['2027-03-08 1 tablet', '2027-03-09 1 tablet', '2027-03-10 2 tablets', '2027-03-11 2 tablets']);

    expect(await a.ok(a.post(`/api/medications/${med.id}/refills`, { filledOn: '2027-03-01' }))).toEqual({ nextRefillDue: '2027-03-31', refillsRemaining: 2 });
    await a.ok(a.post(`/api/medications/${med.id}/stop`, { stoppedOn: '2027-03-20', reason: 'Switched medication' }));
    const after = await a.ok(a.get('/api/events?from=2027-03-19T00:00:00Z&to=2027-03-23T00:00:00Z&type=medication'));
    expect(after.map((e: any) => e.start.slice(0, 10))).toEqual(['2027-03-19', '2027-03-20']);
    const final = await a.ok(a.get(`/api/medications/${med.id}`));
    expect(final.status).toBe('stopped');
    expect(final.history.map((x: any) => x.kind)).toEqual(['started', 'schedule_changed', 'refilled', 'stopped']);
    expect(final.history[1].detail).toMatchObject({ from: { dose: '1 tablet' }, to: { dose: '2 tablets' }, reason: 'Dose increased by clinician' });
    // Medication reminders are fixed: the planner never moves them.
    expect((await getPool().query(`SELECT count(*)::int n FROM events WHERE type='medication' AND (flexibility<>'fixed' OR NOT locked)`)).rows[0].n).toBe(0);
  });

  it('a visit can change or stop an existing medication, again only on confirmation', async () => {
    const a = h.alex;
    const med = await a.ok(a.post('/api/medications', { profileId: h.ids.casey, name: 'Cetirizine', strength: '5 mg', schedule: { effectiveFrom: '2027-02-01', dose: '1 tablet', times: ['20:00'] } }));
    const { visitId, rx } = await visitWithRx();
    const change = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Cetirizine: increase to 2 tablets from March 5' }));
    await a.ok(a.post(`/api/visit-items/${change.id}/apply`, { action: 'change', medicationId: med.id, schedule: { effectiveFrom: '2027-03-05', dose: '2 tablets', times: ['20:00'] } }));
    const m = await a.ok(a.get(`/api/medications/${med.id}`));
    expect(m.schedules.map((s: any) => s.dose)).toEqual(['1 tablet', '2 tablets']);
    expect(m.history.at(-1)).toMatchObject({ kind: 'schedule_changed', visit_id: visitId, detail: { reason: 'Changed at visit with Dr. Lee (fictional)' } });
    // Dismissing a proposal leaves the list alone.
    await a.ok(a.patch(`/api/visit-items/${rx.id}`, { status: 'dismissed' }));
    expect((await a.post(`/api/visit-items/${rx.id}/apply`, { action: 'start', name: 'Amoxicillin' })).status).toBe(400);
    // Applying to another person's medication is refused.
    const other = await a.ok(a.post('/api/medications', { profileId: h.ids.alex, name: 'Vitamin D' }));
    const stop = await a.ok(a.post(`/api/visits/${visitId}/items`, { kind: 'prescription', body: 'Stop vitamin D' }));
    expect((await a.post(`/api/visit-items/${stop.id}/apply`, { action: 'stop', medicationId: other.id, stoppedOn: '2027-03-01' })).status).toBe(400);
  });
});
