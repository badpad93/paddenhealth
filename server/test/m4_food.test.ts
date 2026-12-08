// Milestone 4 — foods, barcodes (fixture provider), recipes, meal assignment, intake, grocery list, goals.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshApp, resetDb, seedHouseholds } from './helpers';
import { closePool } from '../src/db';
import { FixtureBarcodeProvider, setBarcodeProvider } from '../src/food';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;
let provider: FixtureBarcodeProvider;
beforeEach(async () => {
  app ??= await freshApp(); await resetDb(); h = await seedHouseholds(app);
  provider = new FixtureBarcodeProvider(); setBarcodeProvider(provider);
});
afterAll(async () => { await app?.close(); await closePool(); });

async function pantry() {
  const a = h.alex;
  const mk = (b: any) => a.ok(a.post('/api/foods', b));
  return {
    tortilla: (await mk({ name: 'Corn tortilla', servingSize: 1, servingUnit: 'tortilla', servingGrams: 26, nutrients: { energy_kcal: 57, protein_g: 1.5, carbs_g: 12, fat_g: 0.7 } })).id,
    beef: (await mk({ name: 'Ground beef 85%', servingSize: 4, servingUnit: 'oz', servingGrams: 113, nutrients: { energy_kcal: 280, protein_g: 19, carbs_g: 0, fat_g: 22, fiber_g: 0 } })).id,
    cheese: (await mk({ name: 'Shredded cheddar', servingSize: 0.25, servingUnit: 'cup', servingGrams: 28, nutrients: { energy_kcal: 110, protein_g: 7, carbs_g: 1, fat_g: 9 } , allergens: ['milk'] })).id,
    salsa: (await mk({ name: 'Salsa', servingSize: 2, servingUnit: 'tbsp', servingGrams: 32, nutrients: { energy_kcal: 10, carbs_g: 2, sodium_mg: 230 } })).id,
    apple: (await mk({ name: 'Apple', servingSize: 1, servingUnit: 'medium', servingGrams: 182, nutrients: { energy_kcal: 95, protein_g: 0.5, carbs_g: 25, fat_g: 0.3, fiber_g: 4.4 } })).id,
  };
}

describe('milestone 4: meals, intake, grocery', () => {
  it('tacos for two with one changed portion plus a separate snack: per-person intake, combined grocery list, untouched recipe', async () => {
    const f = await pantry();
    const a = h.alex;
    const recipe = await a.ok(a.post('/api/recipes', { name: 'Beef tacos', yieldServings: 4, ingredients: [
      { foodId: f.tortilla, quantity: 8 }, { foodId: f.beef, quantity: 452, unit: 'g' }, { foodId: f.cheese, quantity: 2 }, { foodId: f.salsa, quantity: 2 },
    ] }));
    const before = await a.ok(a.get(`/api/recipes/${recipe.id}`));
    expect(before.perServing.energy_kcal).toEqual({ value: 454, partial: false });

    const tacos = await a.ok(a.post('/api/meal-plans', { recipeId: recipe.id, start: '2027-03-03T00:30:00Z', end: '2027-03-03T01:15:00Z',
      people: [{ profileId: h.ids.alex, multiplier: 2 }, { profileId: h.ids.casey, multiplier: 2 }] }));
    // Change one person's portion for this occurrence: Casey has one serving, no salsa.
    await a.ok(a.patch(`/api/meal-plans/${tacos.eventId}/portions/${h.ids.casey}`, { multiplier: 1, overrides: [{ foodId: f.salsa, action: 'remove' }] }));
    // A separate à la carte snack (no recipe) for Casey.
    const snack = await a.ok(a.post('/api/meal-plans', { title: 'Snack', items: [{ foodId: f.apple, servings: 1 }], start: '2027-03-02T20:00:00Z', end: '2027-03-02T20:15:00Z', people: [{ profileId: h.ids.casey }] }));

    // The meal shows once on the shared calendar with both people.
    const cal = await a.ok(a.get('/api/events?from=2027-03-02T00:00:00Z&to=2027-03-04T00:00:00Z&type=meal'));
    expect(cal.map((e: any) => [e.title, e.participants.length])).toEqual([['Snack', 1], ['Beef tacos', 2]]);

    await a.ok(a.post(`/api/meal-plans/${tacos.eventId}/log`, {}));
    await a.ok(a.post(`/api/meal-plans/${tacos.eventId}/log`, {})); // idempotent
    await a.ok(a.post(`/api/meal-plans/${snack.eventId}/log`, {}));

    const day = 'from=2027-03-02T00:00:00Z&to=2027-03-04T00:00:00Z';
    const alexIntake = await a.ok(a.get(`/api/intake?profileId=${h.ids.alex}&${day}`));
    const caseyIntake = await a.ok(a.get(`/api/intake?profileId=${h.ids.casey}&${day}`));
    expect(alexIntake.totals.energy_kcal.value).toBe(908);   // 2 servings x 454
    expect(caseyIntake.totals.energy_kcal.value).toBe(544);  // 1 serving without salsa (449) + apple (95)
    expect(caseyIntake.entries.map((e: any) => e.label)).toContain('Snack: Apple');
    expect(caseyIntake.entries.some((e: any) => e.label.includes('Salsa'))).toBe(false);
    // Missing nutrient values are unknown, not zero: cheese/tortilla have no fiber value.
    expect(caseyIntake.totals.fiber_g).toEqual({ value: 4.4, partial: true });
    expect(alexIntake.totals.sodium_mg).toEqual({ value: 230, partial: true });

    const grocery = await a.ok(a.get(`/api/grocery?${day}`));
    const g = Object.fromEntries(grocery.map((x: any) => [x.name, [x.quantity, x.unit, x.grams]]));
    expect(g).toEqual({
      'Apple': [1, 'medium', 182], 'Corn tortilla': [6, 'tortilla', 156], 'Ground beef 85%': [12, 'oz', 339],
      'Salsa': [2, 'tbsp', 32], 'Shredded cheddar': [0.375, 'cup', 42],
    });

    const after = await a.ok(a.get(`/api/recipes/${recipe.id}`));
    expect(after.ingredients).toEqual(before.ingredients);
    expect(after.yield_servings).toBe(4);

    // Access boundary.
    expect((await h.morgan.get(`/api/meal-plans/${tacos.eventId}`)).status).toBe(404);
    expect((await h.blake.get(`/api/intake?profileId=${h.ids.casey}&${day}`)).status).toBe(404);
    expect(await h.morgan.ok(h.morgan.get(`/api/grocery?${day}`))).toEqual([]);
  });

  it('warns about allergies and avoided foods when assigning a meal', async () => {
    const f = await pantry();
    await h.alex.ok(h.alex.put(`/api/profiles/${h.ids.casey}/food-preferences`, [{ kind: 'allergy', term: 'milk' }, { kind: 'avoid', term: 'salsa' }]));
    const r = await h.alex.ok(h.alex.post('/api/meal-plans', { title: 'Nachos', items: [{ foodId: f.cheese, servings: 1 }, { foodId: f.salsa, servings: 1 }, { foodId: f.tortilla, servings: 3 }],
      start: '2027-03-03T00:00:00Z', end: '2027-03-03T00:30:00Z', people: [{ profileId: h.ids.alex }, { profileId: h.ids.casey }] }));
    expect(r.warnings.map((w: any) => `${w.kind}:${w.food}`).sort()).toEqual(['allergy:Shredded cheddar', 'avoid:Salsa']);
    expect(r.warnings.every((w: any) => w.profile_id === h.ids.casey)).toBe(true);
  });
});

describe('milestone 4: barcode lookup and food data', () => {
  it('caches provider hits, unknown barcodes and household corrections', async () => {
    const a = h.alex;
    const first = await a.ok(a.get('/api/barcodes/0000000000017'));
    expect(first).toMatchObject({ status: 'found', cached: false, food: { name: 'Crunchy Apple Chips (fixture)', serving_grams: 28 } });
    expect(first.food.nutrients.fiber_g).toBeNull(); // unknown stays unknown
    expect((await a.ok(a.get('/api/barcodes/0000000000017'))).cached).toBe(true);
    // The same pack read as 12-digit UPC-A (how scanners and US labels show it) finds the same food.
    expect(await a.ok(a.get('/api/barcodes/000000000017'))).toMatchObject({ cached: true, food: { id: first.food.id } });
    expect((await a.ok(a.get('/api/foods?q=000000000017'))).map((f: any) => f.id)).toEqual([first.food.id]);
    expect(provider.calls).toBe(1);

    expect(await a.ok(a.get('/api/barcodes/0000000000999'))).toMatchObject({ status: 'unknown', cached: false });
    expect(await a.ok(a.get('/api/barcodes/0000000000999'))).toMatchObject({ status: 'unknown', cached: true });
    expect(provider.calls).toBe(2);
    await a.ok(a.post('/api/barcodes/0000000000999/label', { name: 'Granola (label)', servingSize: 0.5, servingUnit: 'cup', servingGrams: 55, nutrients: { energy_kcal: 240 } }));
    expect(await a.ok(a.get('/api/barcodes/0000000000999'))).toMatchObject({ status: 'corrected', food: { name: 'Granola (label)' } });

    await a.ok(a.patch(`/api/foods/${first.food.id}`, { nutrients: { energy_kcal: 140, fiber_g: 3 } }));
    const corrected = await a.ok(a.get('/api/barcodes/0000000000017'));
    expect(corrected).toMatchObject({ status: 'corrected', food: { nutrients: { energy_kcal: 140, fiber_g: 3 } } });
    expect(provider.calls).toBe(2);
    // Another household does not see this household's cache or corrections.
    expect((await h.morgan.ok(h.morgan.get('/api/barcodes/0000000000017'))).cached).toBe(false);
    expect((await h.morgan.ok(h.morgan.get('/api/foods?q=Granola')))).toEqual([]);
  });

  it('imports foods from a spreadsheet with row errors and blank nutrients as unknown', async () => {
    const csv = 'name,brand,barcode,serving_size,serving_unit,serving_grams,energy_kcal,protein_g,carbs_g,fat_g,sat_fat_g,fiber_g,sugar_g,sodium_mg,allergens\n' +
      'Rice,,,0.25,cup,45,160,3,36,0,,,,0,\n,Nameless,,1,each,,,,,,,,,,\nYogurt,,,1,cup,227,150,8,17,4,,,,,milk\nOats,,,abc,cup,,,,,,,,,,\n';
    const boundary = 'xx';
    const res = await app.inject({ method: 'POST', url: '/api/foods/import', headers: { cookie: h.alex.cookie, 'x-fht-csrf': '1', 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="foods.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n` });
    expect(res.json()).toEqual({ inserted: 2, errors: [{ row: 3, error: 'missing name' }, { row: 5, error: 'bad serving_size "abc"' }] });
    const [rice] = await h.alex.ok(h.alex.get('/api/foods?q=Rice'));
    expect(rice.nutrients).toMatchObject({ energy_kcal: 160, fiber_g: null, sodium_mg: 0 });
  });
});

describe('milestone 4: goals', () => {
  it('supports several active goals with one primary', async () => {
    const a = h.alex;
    const g1 = await a.ok(a.post('/api/goals', { profileId: h.ids.alex, kind: 'endurance', title: 'Run a 10k', isPrimary: true, deadline: '2027-06-01',
      baseline: { metric: 'run_minutes_5k', value: 34 }, target: { metric: 'run_minutes_10k', value: 60 },
      availability: [{ weekday: 2, start: '06:00', end: '08:00' }, { weekday: 6, start: '08:00', end: '11:00' }], equipment: ['running shoes'], preferences: { sessionsPerWeek: 3, sessionMinutes: 45 } }));
    await a.ok(a.post('/api/goals', { profileId: h.ids.alex, kind: 'strength', title: 'Bodyweight strength', isPrimary: true, equipment: ['pull-up bar'] }));
    const list = await a.ok(a.get(`/api/profiles/${h.ids.alex}/goals`));
    expect(list).toHaveLength(2);
    expect(list.filter((g: any) => g.is_primary).map((g: any) => g.title)).toEqual(['Bodyweight strength']);
    expect(list.find((g: any) => g.id === g1.id).status).toBe('active');
    expect((await h.blake.get(`/api/profiles/${h.ids.alex}/goals`)).status).toBe(404);
  });
});
