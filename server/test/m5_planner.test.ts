// Milestone 5 — adaptive replanning and undo, driven through the Google FIXTURE calendar.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshApp, resetDb, seedHouseholds } from './helpers';
import { closePool, getPool } from '../src/db';
import { FakeGoogleCalendar } from '../src/google';
import { setFixtureApi } from '../src/sync';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;
let g: FakeGoogleCalendar;
const WEEK = 'from=2027-03-01T00:00:00Z&to=2027-03-08T00:00:00Z';
const FRI = new Date('2027-03-05T15:00:00Z'); // Friday 9:00 America/Chicago

beforeEach(async () => {
  app ??= await freshApp();
  await resetDb();
  g = new FakeGoogleCalendar();
  g.addCalendar('work@fixture', 'Work', 'owner');
  setFixtureApi(g);
  h = await seedHouseholds(app);
});
afterAll(async () => { await app?.close(); await closePool(); });

async function setup() {
  const a = h.alex;
  await a.ok(a.post('/api/integrations/google/fixture'));
  const src = (await a.ok(a.get('/api/integrations/google'))).connections[0].sources[0].id;
  await a.ok(a.patch(`/api/calendar-sources/${src}`, { selected: true, defaultProfileId: h.ids.alex, defaultType: 'work' }));
  const master = g.userCreate('work@fixture', { summary: 'Shift', start: { dateTime: '2027-03-01T15:00:00Z', timeZone: 'America/Chicago' },
    end: { dateTime: '2027-03-01T23:00:00Z', timeZone: 'America/Chicago' }, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'] });
  await a.ok(a.post(`/api/calendar-sources/${src}/sync`));
  // Primary goal: one 60-minute session, only available Friday 17:00–21:00 local.
  await a.ok(a.post('/api/goals', { profileId: h.ids.alex, kind: 'endurance', title: 'Run a 10k', isPrimary: true,
    availability: [{ weekday: 5, start: '17:00', end: '21:00' }], preferences: { sessionsPerWeek: 1, sessionMinutes: 60 } }));
  const gen = await a.ok(a.post('/api/planner/generate', { profileId: h.ids.alex, weekStart: '2027-03-01' }));
  expect(gen).toMatchObject({ workouts: 1, unplaced: [] });
  const [workout] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
  return { src, master, workout, sync: () => a.ok(a.post(`/api/calendar-sources/${src}/sync`)) };
}
const plannerSets = async () => (await getPool().query(`SELECT count(*)::int AS n FROM change_sets WHERE kind='planner'`)).rows[0].n;

describe('milestone 5: adaptive replanning and undo', () => {
  it('moves a workout only within its window, flags a conflict when every slot is full, and undo is respected by the next sync', async () => {
    const a = h.alex;
    const { master, workout, sync } = await setup();
    expect(workout).toMatchObject({ title: 'Run (60 min)', start: '2027-03-05T23:00:00.000Z', flexibility: 'flexible' }); // Fri 17:00 local

    // Routine sync with nothing changed leaves the week alone.
    const setsBefore = await plannerSets();
    const quiet = await sync();
    expect(quiet.replan ?? null).toBeNull();
    expect(await plannerSets()).toBe(setsBefore);

    // In Google: Friday's fixed shift moves to 12:00–20:00 local, overlapping the run.
    g.userMoveInstance('work@fixture', master, FRI, new Date('2027-03-05T18:00:00Z'), new Date('2027-03-06T02:00:00Z'));
    const r = await sync();
    expect(r.replan.moved).toHaveLength(1);
    let [w] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    expect(w.start).toBe('2027-03-06T02:00:00.000Z');     // Fri 20:00 local: still Friday, still inside 17–21
    expect(+new Date(w.end) - +new Date(w.start)).toBe(3600_000); // duration preserved
    const shifts = await a.ok(a.get(`/api/events?${WEEK}&type=work`));
    expect(shifts[2].start).toBe('2027-03-05T18:00:00.000Z'); // the fixed shift itself is never moved
    const [change] = await a.ok(a.get(`/api/planner/changes?profileId=${h.ids.alex}`));
    expect(change).toMatchObject({ trigger: 'google:Work', reason: 'Calendar changed in Google' });
    expect(change.records[0].before.start_at).toBe('2027-03-05T23:00:00.000Z');
    expect(change.records[0].after).toMatchObject({ start_at: '2027-03-06T02:00:00.000Z', why: 'Shift now overlaps' });
    // Re-running the same sync does not move anything again.
    expect((await sync()).replan ?? null).toBeNull();

    // Fill every remaining slot in the window: a fixed event 20:00–21:00 Friday.
    const filler = await a.ok(a.post('/api/events', { type: 'other', title: 'School concert', start: '2027-03-06T02:00:00Z', end: '2027-03-06T03:00:00Z' }));
    expect(filler.replan.conflicts).toHaveLength(1);
    [w] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    expect(w.start).toBe('2027-03-06T02:00:00.000Z'); // not pushed outside its window
    const pcs = await a.ok(a.get('/api/planner/conflicts'));
    expect(pcs).toHaveLength(1);
    expect(pcs[0].reason).toMatch(/no free slot within its same day window/);
    expect(pcs[0].choices.map((c: any) => c.id)).toEqual(['skip', 'keep']);
    // Visible even in a workouts-only view.
    expect((await a.ok(a.get(`/api/conflicts?${WEEK}`))).some((c: any) => [c.a.title, c.b.title].includes('Run (60 min)'))).toBe(true);
    // Another household / ungranted member sees none of it.
    expect(await h.blake.ok(h.blake.get('/api/planner/conflicts'))).toEqual([]);
    expect(await h.blake.ok(h.blake.get('/api/planner/changes'))).toEqual([]);
    expect((await h.morgan.post(`/api/planner/changes/${change.id}/undo`)).status).toBe(404);

    // One-tap undo of the Google-triggered move: back to 17:00 and kept there as a manual override.
    const undo = await a.ok(a.post(`/api/planner/changes/${change.id}/undo`));
    expect(undo.conflicts).toEqual([]);
    [w] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    expect(w.start).toBe('2027-03-05T23:00:00.000Z');
    expect(await a.ok(a.get('/api/planner/conflicts'))).toEqual([]);

    // Next sync carries a real change (Wednesday's shift moves); the planner leaves the overridden workout alone.
    g.userMoveInstance('work@fixture', master, new Date('2027-03-03T15:00:00Z'), new Date('2027-03-03T16:00:00Z'), new Date('2027-03-04T00:00:00Z'));
    const r2 = await sync();
    expect(r2.updated).toBe(1);
    expect(r2.replan.moved).toEqual([]);
    [w] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    expect(w.start).toBe('2027-03-05T23:00:00.000Z');
    // The overlap the person accepted is still shown, not hidden.
    expect((await a.ok(a.get(`/api/conflicts?${WEEK}`))).some((c: any) => [c.a.title, c.b.title].sort().join() === 'Run (60 min),Shift')).toBe(true);
  });

  it('undo that would overwrite a newer manual edit keeps the edit and reports a conflict', async () => {
    const a = h.alex;
    const { master, sync } = await setup();
    g.userMoveInstance('work@fixture', master, FRI, new Date('2027-03-05T18:00:00Z'), new Date('2027-03-06T02:00:00Z'));
    await sync();
    const [w] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    // The person drags the workout to 20:30 themselves.
    await a.ok(a.patch(`/api/events/${w.id}`, { start: '2027-03-06T02:30:00Z', end: '2027-03-06T03:30:00Z' }));
    const [change] = (await a.ok(a.get('/api/planner/changes'))).filter((c: any) => c.trigger === 'google:Work');
    const undo = await a.ok(a.post(`/api/planner/changes/${change.id}/undo`));
    expect(undo.conflicts).toHaveLength(1);
    expect(undo.conflicts[0].reason).toMatch(/your edit was kept/);
    const [after] = await a.ok(a.get(`/api/events?${WEEK}&type=workout`));
    expect(after.start).toBe('2027-03-06T02:30:00.000Z');
  });

  it('conflict choices: skip cancels only that session, and meals respect allergies and existing locked meals', async () => {
    const a = h.alex;
    const { master, sync } = await setup();
    g.userMoveInstance('work@fixture', master, FRI, new Date('2027-03-05T18:00:00Z'), new Date('2027-03-06T03:00:00Z')); // shift until 21:00
    const r = await sync();
    expect(r.replan.conflicts).toHaveLength(1);
    const [pc] = await a.ok(a.get('/api/planner/conflicts'));
    await a.ok(a.post(`/api/planner/conflicts/${pc.id}/resolve`, { choice: 'skip' }));
    expect(await a.ok(a.get(`/api/events?${WEEK}&type=workout`))).toEqual([]);
    expect(await a.ok(a.get('/api/planner/conflicts'))).toEqual([]);

    // Meal planning: Casey is allergic to milk; a locked meal already exists on Tuesday.
    const food = (b: any) => a.ok(a.post('/api/foods', b));
    const cheese = (await food({ name: 'Cheddar', servingSize: 1, servingUnit: 'oz', nutrients: { energy_kcal: 110 }, allergens: ['milk'] })).id;
    const rice = (await food({ name: 'Rice', servingSize: 1, servingUnit: 'cup', nutrients: { energy_kcal: 200 } })).id;
    await a.ok(a.post('/api/recipes', { name: 'Mac and cheese', yieldServings: 2, ingredients: [{ foodId: cheese, quantity: 2 }] }));
    await a.ok(a.post('/api/recipes', { name: 'Rice bowl', yieldServings: 2, ingredients: [{ foodId: rice, quantity: 2 }] }));
    await a.ok(a.put(`/api/profiles/${h.ids.casey}/food-preferences`, [{ kind: 'allergy', term: 'milk' }]));
    await a.ok(a.post('/api/goals', { profileId: h.ids.casey, kind: 'general_fitness', title: 'Play outside', isPrimary: true, preferences: { sessionsPerWeek: 2, sessionMinutes: 30 } }));
    await a.ok(a.post('/api/meal-plans', { title: 'Birthday dinner', items: [{ foodId: rice, servings: 1 }], start: '2027-03-03T00:30:00Z', end: '2027-03-03T01:30:00Z',
      people: [{ profileId: h.ids.casey }], locked: true }));
    const gen = await a.ok(a.post('/api/planner/generate', { profileId: h.ids.casey, weekStart: '2027-03-01', meals: true }));
    expect(gen.skippedMealDays).toEqual(['2027-03-02']);
    const meals = await a.ok(a.get(`/api/events?from=2027-03-01T06:00:00Z&to=2027-03-08T06:00:00Z&type=meal&person=${h.ids.casey}`));
    expect(meals.filter((m: any) => m.title === 'Mac and cheese')).toEqual([]);
    expect(meals.filter((m: any) => m.title === 'Rice bowl')).toHaveLength(6);
    expect(meals.filter((m: any) => m.title === 'Meal prep')).toHaveLength(1);
    expect(meals.find((m: any) => m.title === 'Birthday dinner').locked).toBe(true);
    // Generating twice is refused rather than duplicating the week.
    expect((await a.post('/api/planner/generate', { profileId: h.ids.casey, weekStart: '2027-03-01' })).status).toBe(400);
  });
});
