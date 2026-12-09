import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one, tx } from './db';
import { Access, assertCan, can, permittedProfiles } from './authz';
import { badRequest, notFound } from './errors';
import { config } from './config';
import { createEvent } from './calendar';
import { canonicalBarcode } from '../../web/src/barcode';

export const NUTRIENTS = ['energy_kcal', 'protein_g', 'carbs_g', 'fat_g', 'sat_fat_g', 'fiber_g', 'sugar_g', 'sodium_mg'] as const;
export type Nutrients = Partial<Record<(typeof NUTRIENTS)[number], number | null>>;
export type Totals = Record<string, { value: number | null; partial: boolean }>;

// ---- barcode providers ---------------------------------------------------------------------------
export interface ProductInfo { name: string; brand?: string | null; servingSize: number; servingUnit: string; servingGrams?: number | null; nutrients: Nutrients; allergens: string[]; ref: string }
export interface BarcodeProvider { name: string; lookup(barcode: string): Promise<ProductInfo | null> }

/** Open Food Facts (public API). UNVERIFIED in CI: network calls are not made by tests. */
export class OpenFoodFactsProvider implements BarcodeProvider {
  name = 'openfoodfacts';
  async lookup(barcode: string): Promise<ProductInfo | null> {
    const r = await fetch(`${config.openFoodFactsBaseUrl}/api/v2/product/${encodeURIComponent(barcode)}.json?fields=product_name,brands,serving_size,serving_quantity,nutriments,allergens_tags`,
      { headers: { 'User-Agent': 'FamilyHealthTracker/1.0 (self-hosted)' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`barcode provider error ${r.status}`);
    const j = await r.json();
    if (j.status !== 1 || !j.product) return null;
    const p = j.product, n = p.nutriments ?? {};
    const perServing = p.serving_quantity && n['energy-kcal_serving'] !== undefined;
    const pick = (k: string, scale = 1) => { const v = n[`${k}_${perServing ? 'serving' : '100g'}`]; return typeof v === 'number' ? v * scale : null; };
    return {
      name: p.product_name || `Product ${barcode}`, brand: p.brands ?? null,
      servingSize: perServing ? 1 : 100, servingUnit: perServing ? (p.serving_size || 'serving') : 'g', servingGrams: perServing ? Number(p.serving_quantity) || null : 100,
      nutrients: { energy_kcal: pick('energy-kcal'), protein_g: pick('proteins'), carbs_g: pick('carbohydrates'), fat_g: pick('fat'), sat_fat_g: pick('saturated-fat'),
        fiber_g: pick('fiber'), sugar_g: pick('sugars'), sodium_mg: pick('sodium', 1000) },
      allergens: (p.allergens_tags ?? []).map((t: string) => t.replace(/^en:/, '')), ref: `off:${barcode}`,
    };
  }
}

/** FIXTURE provider with fictional products, for tests and offline development. */
export class FixtureBarcodeProvider implements BarcodeProvider {
  name = 'fixture';
  calls = 0;
  products: Record<string, ProductInfo> = {
    '0000000000017': { name: 'Crunchy Apple Chips (fixture)', brand: 'Orchard Test Co', servingSize: 1, servingUnit: 'bag', servingGrams: 28, nutrients: { energy_kcal: 130, protein_g: 0, carbs_g: 30, fat_g: 1, fiber_g: null }, allergens: [], ref: 'fixture:17' },
    '0000000000024': { name: 'Peanut Butter Bar (fixture)', brand: 'Test Snacks', servingSize: 1, servingUnit: 'bar', servingGrams: 40, nutrients: { energy_kcal: 190, protein_g: 7, fat_g: 11 }, allergens: ['peanuts'], ref: 'fixture:24' },
  };
  async lookup(barcode: string) { this.calls += 1; return this.products[barcode] ?? null; }
}

let provider: BarcodeProvider | null = null;
export function getBarcodeProvider(): BarcodeProvider {
  if (!provider) provider = config.barcodeProvider === 'fixture' ? new FixtureBarcodeProvider() : new OpenFoodFactsProvider();
  return provider;
}
export function setBarcodeProvider(p: BarcodeProvider) { provider = p; }

// ---- foods --------------------------------------------------------------------------------------
export interface FoodInput { name: string; brand?: string | null; barcode?: string | null; servingSize?: number; servingUnit?: string; servingGrams?: number | null; nutrients?: Nutrients; allergens?: string[]; source?: string }

function cleanNutrients(n: Nutrients = {}): Nutrients {
  const out: Nutrients = {};
  for (const k of NUTRIENTS) { const v = (n as any)[k]; out[k] = v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v); }
  return out;
}

export async function createFood(db: Db, access: Access, f: FoodInput) {
  return one(db, `INSERT INTO foods (household_id, name, brand, barcode, serving_size, serving_unit, serving_grams, nutrients, allergens, source, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [access.actor.householdId, f.name, f.brand ?? null, f.barcode ? canonicalBarcode(f.barcode) : null, f.servingSize ?? 1, f.servingUnit ?? 'serving', f.servingGrams ?? null,
      cleanNutrients(f.nutrients), (f.allergens ?? []).map((a) => a.toLowerCase().trim()), f.source ?? 'manual', access.actor.profileId]);
}

export async function updateFood(db: Db, access: Access, id: string, f: Partial<FoodInput>) {
  const cur = await one(db, `SELECT * FROM foods WHERE id=$1 AND household_id=$2`, [id, access.actor.householdId]);
  if (!cur) throw notFound();
  await db.query(`UPDATE foods SET name=$2, brand=$3, serving_size=$4, serving_unit=$5, serving_grams=$6, nutrients=$7, allergens=$8,
      source = CASE WHEN source='provider' THEN 'correction' ELSE source END, updated_at=now() WHERE id=$1`,
    [id, f.name ?? cur.name, f.brand ?? cur.brand, f.servingSize ?? cur.serving_size, f.servingUnit ?? cur.serving_unit, f.servingGrams ?? cur.serving_grams,
      f.nutrients ? cleanNutrients(f.nutrients) : cur.nutrients, f.allergens ?? cur.allergens]);
  // A correction to a scanned product is what the household gets next time it scans that barcode.
  if (cur.barcode) await db.query(`INSERT INTO barcode_cache (household_id, barcode, status, food_id, provider) VALUES ($1,$2,'corrected',$3,'household')
    ON CONFLICT (household_id, barcode) DO UPDATE SET status='corrected', food_id=EXCLUDED.food_id, fetched_at=now()`, [access.actor.householdId, cur.barcode, id]);
}

export async function searchFoods(db: Db, access: Access, q: string) {
  return many(db, `SELECT * FROM foods WHERE household_id=$1 AND (name ILIKE $2 OR brand ILIKE $2 OR barcode = $3) ORDER BY name LIMIT 50`,
    [access.actor.householdId, `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`, canonicalBarcode(q)]);
}

/** Barcode scan: household cache first (corrections and known-unknowns), then the provider; the result is cached. */
export async function lookupBarcode(db: Db, access: Access, raw: string) {
  if (!/^\d{6,14}$/.test(raw)) throw badRequest('barcode must be 6-14 digits');
  const barcode = canonicalBarcode(raw);
  const cached = await one(db, `SELECT * FROM barcode_cache WHERE household_id=$1 AND barcode=$2`, [access.actor.householdId, barcode]);
  if (cached) {
    if (cached.status === 'unknown') return { status: 'unknown' as const, cached: true, food: null };
    const food = cached.food_id ? await one(db, `SELECT * FROM foods WHERE id=$1`, [cached.food_id]) : null;
    if (food) return { status: cached.status as 'found' | 'corrected', cached: true, food };
  }
  const p = getBarcodeProvider();
  const info = await p.lookup(barcode);
  if (!info) {
    await db.query(`INSERT INTO barcode_cache (household_id, barcode, status, provider) VALUES ($1,$2,'unknown',$3) ON CONFLICT (household_id, barcode) DO UPDATE SET status='unknown', fetched_at=now()`,
      [access.actor.householdId, barcode, p.name]);
    return { status: 'unknown' as const, cached: false, food: null };
  }
  const food = await createFood(db, access, { name: info.name, brand: info.brand, barcode, servingSize: info.servingSize, servingUnit: info.servingUnit, servingGrams: info.servingGrams, nutrients: info.nutrients, allergens: info.allergens, source: 'provider' });
  await db.query(`UPDATE foods SET provider_ref=$2 WHERE id=$1`, [food!.id, info.ref]);
  await db.query(`INSERT INTO barcode_cache (household_id, barcode, status, food_id, provider) VALUES ($1,$2,'found',$3,$4) ON CONFLICT (household_id, barcode) DO UPDATE SET status='found', food_id=EXCLUDED.food_id, fetched_at=now()`,
    [access.actor.householdId, barcode, food!.id, p.name]);
  return { status: 'found' as const, cached: false, food };
}

/** Manual label entry for an unknown barcode; the household cache then resolves the barcode to this food. */
export async function labelEntry(db: Db, access: Access, raw: string, f: FoodInput) {
  const barcode = canonicalBarcode(raw);
  const food = await createFood(db, access, { ...f, barcode, source: 'label' });
  await db.query(`INSERT INTO barcode_cache (household_id, barcode, status, food_id, provider) VALUES ($1,$2,'corrected',$3,'household')
    ON CONFLICT (household_id, barcode) DO UPDATE SET status='corrected', food_id=EXCLUDED.food_id, fetched_at=now()`, [access.actor.householdId, barcode, food!.id]);
  return food;
}

// ---- recipes & meals ----------------------------------------------------------------------------
export async function createRecipe(c: PoolClient, access: Access, r: { name: string; yieldServings: number; instructions?: string; tags?: string[]; ingredients: { foodId: string; quantity: number; unit?: 'serving' | 'g' }[] }) {
  const rec = await one(c, `INSERT INTO recipes (household_id, name, yield_servings, instructions, tags, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [access.actor.householdId, r.name, r.yieldServings, r.instructions ?? null, r.tags ?? [], access.actor.profileId]);
  let i = 0;
  for (const ing of r.ingredients) {
    const f = await one(c, `SELECT serving_grams FROM foods WHERE id=$1 AND household_id=$2`, [ing.foodId, access.actor.householdId]);
    if (!f) throw badRequest('unknown food in recipe');
    if (ing.unit === 'g' && !f.serving_grams) throw badRequest('this food has no serving weight; enter servings instead of grams');
    await c.query(`INSERT INTO recipe_ingredients (recipe_id, food_id, quantity, unit, position) VALUES ($1,$2,$3,$4,$5)`, [rec!.id, ing.foodId, ing.quantity, ing.unit ?? 'serving', i++]);
  }
  return { id: rec!.id as string };
}

export async function getRecipe(db: Db, access: Access, id: string) {
  const r = await one(db, `SELECT * FROM recipes WHERE id=$1 AND household_id=$2`, [id, access.actor.householdId]);
  if (!r) throw notFound();
  r.ingredients = await many(db, `SELECT ri.food_id, ri.quantity, ri.unit, f.name, f.serving_size, f.serving_unit, f.serving_grams FROM recipe_ingredients ri JOIN foods f ON f.id=ri.food_id WHERE recipe_id=$1 ORDER BY position`, [id]);
  r.perServing = await nutrientsOf(db, (await recipeFoods(db, id, 1 / r.yield_servings)));
  return r;
}

export async function createMeal(c: PoolClient, access: Access, m: { name: string; items: { recipeId?: string; foodId?: string; servings: number }[] }) {
  const meal = await one(c, `INSERT INTO meals (household_id, name, created_by) VALUES ($1,$2,$3) RETURNING id`, [access.actor.householdId, m.name, access.actor.profileId]);
  for (const it of m.items) await c.query(`INSERT INTO meal_items (meal_id, recipe_id, food_id, servings) VALUES ($1,$2,$3,$4)`, [meal!.id, it.recipeId ?? null, it.foodId ?? null, it.servings]);
  return { id: meal!.id as string };
}

// ---- expansion & nutrition math -----------------------------------------------------------------
interface FoodQty { foodId: string; servings: number }

/** Foods in `fraction` of a whole recipe (e.g. 1/yield = one serving). Gram quantities convert via the food's serving weight. */
async function recipeFoods(db: Db, recipeId: string, fraction: number): Promise<FoodQty[]> {
  const ings = await many(db, `SELECT ri.food_id, ri.quantity, ri.unit, f.serving_grams FROM recipe_ingredients ri JOIN foods f ON f.id=ri.food_id WHERE recipe_id=$1`, [recipeId]);
  return ings.map((i) => ({ foodId: i.food_id, servings: (i.unit === 'g' ? i.quantity / i.serving_grams : i.quantity) * fraction }));
}

async function itemFoods(db: Db, items: { recipe_id: string | null; food_id: string | null; servings: number }[], multiplier: number): Promise<FoodQty[]> {
  const out: FoodQty[] = [];
  for (const it of items) {
    if (it.food_id) out.push({ foodId: it.food_id, servings: it.servings * multiplier });
    else {
      const y = (await one(db, `SELECT yield_servings FROM recipes WHERE id=$1`, [it.recipe_id]))!.yield_servings;
      out.push(...(await recipeFoods(db, it.recipe_id!, (it.servings * multiplier) / y)));
    }
  }
  return out;
}

function mergeQty(list: FoodQty[]): FoodQty[] {
  const m = new Map<string, number>();
  for (const f of list) m.set(f.foodId, (m.get(f.foodId) ?? 0) + f.servings);
  return [...m].map(([foodId, servings]) => ({ foodId, servings }));
}

export async function nutrientsOf(db: Db, foods: FoodQty[]): Promise<Totals> {
  const totals: Totals = Object.fromEntries(NUTRIENTS.map((k) => [k, { value: null, partial: false }]));
  if (!foods.length) return totals;
  const rows = new Map((await many(db, `SELECT id, nutrients FROM foods WHERE id = ANY($1)`, [foods.map((f) => f.foodId)])).map((r) => [r.id, r.nutrients]));
  for (const f of foods) {
    if (f.servings === 0) continue;
    const n = rows.get(f.foodId) ?? {};
    for (const k of NUTRIENTS) {
      const v = n[k];
      if (v === null || v === undefined) totals[k].partial = true; // unknown contributes "unknown", never 0
      else totals[k].value = (totals[k].value ?? 0) + v * f.servings;
    }
  }
  for (const k of NUTRIENTS) if (totals[k].value !== null) totals[k].value = Math.round(totals[k].value! * 100) / 100;
  return totals;
}

/** What one person eats from one planned meal: items x multiplier, then per-person overrides. */
export async function personFoods(db: Db, eventId: string, profileId: string): Promise<FoodQty[]> {
  const portion = await one(db, `SELECT multiplier, overrides FROM meal_portions WHERE event_id=$1 AND profile_id=$2`, [eventId, profileId]);
  if (!portion) return [];
  const items = await many(db, `SELECT recipe_id, food_id, servings FROM meal_plan_items WHERE event_id=$1`, [eventId]);
  let foods = mergeQty(await itemFoods(db, items, portion.multiplier));
  for (const o of portion.overrides as { foodId: string; action: 'remove' | 'set' | 'add'; servings?: number }[]) {
    if (o.action === 'remove') foods = foods.filter((f) => f.foodId !== o.foodId);
    else if (o.action === 'set') { foods = foods.filter((f) => f.foodId !== o.foodId); foods.push({ foodId: o.foodId, servings: o.servings ?? 0 }); }
    else if (o.action === 'add') foods.push({ foodId: o.foodId, servings: o.servings ?? 1 });
  }
  return mergeQty(foods);
}

// ---- meal plans (assignment) ---------------------------------------------------------------------
export interface PlanInput {
  title?: string; start: string; end: string; locked?: boolean; flexibility?: 'fixed' | 'flexible';
  mealId?: string; recipeId?: string; recipeServings?: number; items?: { foodId?: string; recipeId?: string; servings: number }[];
  people: { profileId: string; multiplier?: number; overrides?: { foodId: string; action: 'remove' | 'set' | 'add'; servings?: number }[] }[];
  source?: 'manual' | 'planner';
}

export async function allergyWarnings(db: Db, profileIds: string[], foodIds: string[]) {
  if (!profileIds.length || !foodIds.length) return [];
  return many(db, `SELECT p.profile_id, p.kind, p.term, f.id AS food_id, f.name AS food FROM food_preferences p JOIN foods f ON f.id = ANY($2)
    WHERE p.profile_id = ANY($1) AND p.kind IN ('allergy','avoid') AND (lower(f.name) LIKE '%' || lower(p.term) || '%' OR lower(p.term) = ANY(f.allergens))`, [profileIds, foodIds]);
}

export async function createMealPlan(c: PoolClient, access: Access, input: PlanInput) {
  if (!input.people.length) throw badRequest('assign the meal to at least one person');
  for (const p of input.people) assertCan(access, p.profileId, 'nutrition', 'edit');
  let items: { recipe_id: string | null; food_id: string | null; servings: number; meal_id?: string | null }[] = [];
  let title = input.title;
  if (input.mealId) {
    const meal = await one(c, `SELECT name FROM meals WHERE id=$1 AND household_id=$2`, [input.mealId, access.actor.householdId]);
    if (!meal) throw notFound();
    items = (await many(c, `SELECT recipe_id, food_id, servings FROM meal_items WHERE meal_id=$1`, [input.mealId])).map((i) => ({ ...i, meal_id: input.mealId }));
    title ??= meal.name;
  } else if (input.recipeId) {
    const r = await one(c, `SELECT name FROM recipes WHERE id=$1 AND household_id=$2`, [input.recipeId, access.actor.householdId]);
    if (!r) throw notFound();
    items = [{ recipe_id: input.recipeId, food_id: null, servings: input.recipeServings ?? 1 }];
    title ??= r.name;
  } else if (input.items?.length) {
    items = input.items.map((i) => ({ recipe_id: i.recipeId ?? null, food_id: i.foodId ?? null, servings: i.servings })); // à la carte, no recipe needed
  } else throw badRequest('choose a meal, a recipe, or individual items');
  const ev = await createEvent(c, access, { type: 'meal', title: title ?? 'Meal', start: input.start, end: input.end, participantIds: input.people.map((p) => p.profileId),
    locked: input.locked ?? false, flexibility: input.flexibility, source: input.source ?? 'manual' });
  for (const it of items) await c.query(`INSERT INTO meal_plan_items (event_id, recipe_id, food_id, servings, meal_id) VALUES ($1,$2,$3,$4,$5)`, [ev.eventId, it.recipe_id, it.food_id, it.servings, it.meal_id ?? null]);
  for (const p of input.people) await c.query(`INSERT INTO meal_portions (event_id, profile_id, multiplier, overrides) VALUES ($1,$2,$3,$4)`, [ev.eventId, p.profileId, p.multiplier ?? 1, JSON.stringify(p.overrides ?? [])]);
  const foodIds = [...new Set((await Promise.all(input.people.map((p) => personFoods(c, ev.eventId, p.profileId)))).flat().map((f) => f.foodId))];
  return { eventId: ev.eventId, warnings: await allergyWarnings(c, input.people.map((p) => p.profileId), foodIds) };
}

async function planEvent(db: Db, access: Access, eventId: string) {
  const e = await one(db, `SELECT id, household_id, title, start_at, end_at, locked, status FROM events WHERE id=$1 AND type='meal'`, [eventId]);
  if (!e || e.household_id !== access.actor.householdId) throw notFound();
  return e;
}

export async function setPortion(db: Db, access: Access, eventId: string, profileId: string, p: { multiplier?: number; overrides?: unknown[] }) {
  await planEvent(db, access, eventId);
  assertCan(access, profileId, 'nutrition', 'edit');
  const r = await db.query(`UPDATE meal_portions SET multiplier=COALESCE($3,multiplier), overrides=COALESCE($4,overrides) WHERE event_id=$1 AND profile_id=$2`,
    [eventId, profileId, p.multiplier ?? null, p.overrides ? JSON.stringify(p.overrides) : null]);
  if (!r.rowCount) throw notFound();
}

export async function getMealPlan(db: Db, access: Access, eventId: string) {
  const e = await planEvent(db, access, eventId);
  const portions = (await many(db, `SELECT profile_id, multiplier, overrides FROM meal_portions WHERE event_id=$1`, [eventId])).filter((p) => can(access, p.profile_id, 'nutrition', 'view'));
  if (!portions.length) throw notFound();
  const items = await many(db, `SELECT i.recipe_id, i.food_id, i.servings, r.name AS recipe_name, r.yield_servings, f.name AS food_name FROM meal_plan_items i
    LEFT JOIN recipes r ON r.id=i.recipe_id LEFT JOIN foods f ON f.id=i.food_id WHERE event_id=$1`, [eventId]);
  const people = [];
  for (const p of portions) {
    const foods = await personFoods(db, eventId, p.profile_id);
    people.push({ ...p, nutrients: await nutrientsOf(db, foods), foods });
  }
  return { event: e, items, people };
}

/** Log a planned meal as eaten. Idempotent per (meal, person, food). Intake stays separate from the plan. */
export async function logPlannedMeal(c: PoolClient, access: Access, eventId: string, profileIds?: string[]) {
  const e = await planEvent(c, access, eventId);
  const portions = await many(c, `SELECT profile_id FROM meal_portions WHERE event_id=$1`, [eventId]);
  const targets = portions.map((p) => p.profile_id).filter((id) => !profileIds || profileIds.includes(id));
  let created = 0;
  for (const pid of targets) {
    assertCan(access, pid, 'nutrition', 'edit');
    for (const f of await personFoods(c, eventId, pid)) {
      const food = await one(c, `SELECT name FROM foods WHERE id=$1`, [f.foodId]);
      const r = await c.query(`INSERT INTO intake_entries (household_id, profile_id, eaten_at, label, food_id, servings, nutrients, from_event_id, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (from_event_id, profile_id, food_id) WHERE from_event_id IS NOT NULL DO NOTHING`,
        [access.actor.householdId, pid, e.start_at, `${e.title}: ${food!.name}`, f.foodId, f.servings, await nutrientsOf(c, [f]), eventId, access.actor.profileId]);
      created += r.rowCount ?? 0;
    }
  }
  return { created };
}

export async function addIntake(db: Db, access: Access, i: { profileId: string; foodId: string; servings: number; eatenAt: string }) {
  assertCan(access, i.profileId, 'nutrition', 'edit');
  const food = await one(db, `SELECT name FROM foods WHERE id=$1 AND household_id=$2`, [i.foodId, access.actor.householdId]);
  if (!food) throw notFound();
  return one(db, `INSERT INTO intake_entries (household_id, profile_id, eaten_at, label, food_id, servings, nutrients, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [access.actor.householdId, i.profileId, i.eatenAt, food.name, i.foodId, i.servings, await nutrientsOf(db, [{ foodId: i.foodId, servings: i.servings }]), access.actor.profileId]);
}

export async function intakeFor(db: Db, access: Access, profileId: string, from: string, to: string) {
  assertCan(access, profileId, 'nutrition', 'view');
  const entries = await many(db, `SELECT id, eaten_at, label, food_id, servings, nutrients, from_event_id FROM intake_entries WHERE profile_id=$1 AND eaten_at >= $2 AND eaten_at < $3 ORDER BY eaten_at`, [profileId, from, to]);
  const totals: Totals = Object.fromEntries(NUTRIENTS.map((k) => [k, { value: null, partial: false }]));
  for (const e of entries) for (const k of NUTRIENTS) {
    const t = e.nutrients[k];
    if (!t) continue;
    if (t.partial) totals[k].partial = true;
    if (t.value !== null) totals[k].value = Math.round(((totals[k].value ?? 0) + t.value) * 100) / 100;
  }
  return { entries, totals };
}

/** Grocery quantities aggregated across every assigned portion (and overrides) in the range. */
export async function groceryList(db: Db, access: Access, from: string, to: string) {
  const people = permittedProfiles(access, 'nutrition');
  const portions = await many(db, `SELECT mp.event_id, mp.profile_id FROM meal_portions mp JOIN events e ON e.id=mp.event_id
    WHERE e.household_id=$1 AND e.status='confirmed' AND e.start_at >= $2 AND e.start_at < $3 AND mp.profile_id = ANY($4)`, [access.actor.householdId, from, to, people]);
  const all: FoodQty[] = [];
  for (const p of portions) all.push(...(await personFoods(db, p.event_id, p.profile_id)));
  const merged = mergeQty(all).filter((f) => f.servings > 0);
  const foods = new Map((await many(db, `SELECT id, name, serving_size, serving_unit, serving_grams FROM foods WHERE id = ANY($1)`, [merged.map((m) => m.foodId)])).map((f) => [f.id, f]));
  return merged.map((m) => {
    const f = foods.get(m.foodId)!;
    return { foodId: m.foodId, name: f.name, servings: Math.round(m.servings * 1000) / 1000, quantity: Math.round(m.servings * f.serving_size * 1000) / 1000, unit: f.serving_unit,
      grams: f.serving_grams ? Math.round(m.servings * f.serving_grams * 10) / 10 : null };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// ---- spreadsheet import of foods ----------------------------------------------------------------
export async function importFoods(access: Access, rows: Record<string, string>[]) {
  return tx(async (c) => {
    const errors: { row: number; error: string }[] = [];
    let inserted = 0;
    for (const [i, r] of rows.entries()) {
      if (!r.name?.trim()) { errors.push({ row: i + 2, error: 'missing name' }); continue; }
      const size = r.serving_size ? Number(r.serving_size) : 1;
      if (!Number.isFinite(size) || size <= 0) { errors.push({ row: i + 2, error: `bad serving_size "${r.serving_size}"` }); continue; }
      const nutrients: Nutrients = {};
      for (const k of NUTRIENTS) nutrients[k] = r[k] === undefined || r[k].trim() === '' ? null : Number(r[k]);
      await createFood(c, access, { name: r.name.trim(), brand: r.brand || null, barcode: r.barcode || null, servingSize: size, servingUnit: r.serving_unit || 'serving',
        servingGrams: r.serving_grams ? Number(r.serving_grams) : null, nutrients, allergens: (r.allergens ?? '').split(/[;,]/).map((s) => s.trim()).filter(Boolean), source: 'import' });
      inserted += 1;
    }
    return { inserted, errors };
  });
}

// ---- preferences & goals -------------------------------------------------------------------------
export async function setPreferences(db: Db, access: Access, profileId: string, prefs: { kind: 'allergy' | 'avoid' | 'prefer'; term: string }[]) {
  assertCan(access, profileId, 'nutrition', 'edit');
  await db.query(`DELETE FROM food_preferences WHERE profile_id=$1`, [profileId]);
  for (const p of prefs) await db.query(`INSERT INTO food_preferences (profile_id, kind, term) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [profileId, p.kind, p.term.toLowerCase().trim()]);
}
export async function getPreferences(db: Db, access: Access, profileId: string) {
  assertCan(access, profileId, 'nutrition', 'view');
  return many(db, `SELECT kind, term FROM food_preferences WHERE profile_id=$1 ORDER BY kind, term`, [profileId]);
}
