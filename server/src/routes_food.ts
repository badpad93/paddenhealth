import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parse as parseCsv } from 'csv-parse/sync';
import { getPool, many, tx } from './db';
import { requireAccess } from './app';
import { HttpError } from './errors';
import * as food from './food';
import * as goals from './goals';
import { csvRow } from './util';

const uuid = z.string().uuid();
const dt = z.string().datetime({ offset: true });
const Nutr = z.record(z.string(), z.number().nullable()).optional();
const Food = z.object({ name: z.string().min(1).max(200), brand: z.string().max(200).nullable().optional(), barcode: z.string().max(20).nullable().optional(),
  servingSize: z.number().positive().optional(), servingUnit: z.string().max(40).optional(), servingGrams: z.number().positive().nullable().optional(), nutrients: Nutr, allergens: z.array(z.string().max(60)).optional() });
const Override = z.object({ foodId: uuid, action: z.enum(['remove', 'set', 'add']), servings: z.number().min(0).optional() });

export async function registerFoodRoutes(app: FastifyInstance) {
  const db = getPool();
  const id = (req: any) => uuid.parse(req.params.id);

  app.get('/api/foods', async (req) => food.searchFoods(db, await requireAccess(req), z.object({ q: z.string().max(100).default('') }).parse(req.query).q));
  app.post('/api/foods', async (req) => food.createFood(db, await requireAccess(req), Food.parse(req.body)));
  app.patch('/api/foods/:id', async (req) => { await food.updateFood(db, await requireAccess(req), id(req), Food.partial().parse(req.body)); return { ok: true }; });
  app.get('/api/barcodes/:code', async (req) => food.lookupBarcode(db, await requireAccess(req), String((req.params as any).code)));
  app.post('/api/barcodes/:code/label', async (req) => food.labelEntry(db, await requireAccess(req), String((req.params as any).code), Food.parse(req.body)));
  app.get('/api/foods/template.csv', async (_req, reply) => reply.header('Content-Type', 'text/csv').header('Content-Disposition', 'attachment; filename="foods-template.csv"')
    .send([csvRow(['name', 'brand', 'barcode', 'serving_size', 'serving_unit', 'serving_grams', ...food.NUTRIENTS, 'allergens']),
      csvRow(['Corn tortilla', 'Example Mill', '', '1', 'tortilla', '26', '57', '1.5', '12', '0.7', '', '1.6', '', '11', '']) ].join('\r\n') + '\r\n'));
  app.post('/api/foods/import', async (req) => {
    const a = await requireAccess(req);
    const f = await req.file();
    if (!f) throw new HttpError(400, 'file required');
    const rows = parseCsv((await f.toBuffer()).toString('utf8').replace(/^﻿/, ''), { columns: true, skip_empty_lines: true, relax_column_count: true });
    return food.importFoods(a, rows as Record<string, string>[]);
  });

  const Recipe = z.object({ name: z.string().min(1).max(200), yieldServings: z.number().positive(), instructions: z.string().max(20000).optional(), tags: z.array(z.string()).optional(),
    ingredients: z.array(z.object({ foodId: uuid, quantity: z.number().positive(), unit: z.enum(['serving', 'g']).optional() })).min(1) });
  app.post('/api/recipes', async (req) => { const a = await requireAccess(req); const b = Recipe.parse(req.body); return tx((c) => food.createRecipe(c, a, b)); });
  app.get('/api/recipes', async (req) => { const a = await requireAccess(req); return many(db, `SELECT id, name, yield_servings, tags FROM recipes WHERE household_id=$1 ORDER BY name`, [a.actor.householdId]); });
  app.get('/api/recipes/:id', async (req) => food.getRecipe(db, await requireAccess(req), id(req)));
  app.post('/api/meals', async (req) => {
    const a = await requireAccess(req);
    const b = z.object({ name: z.string().min(1).max(200), items: z.array(z.object({ recipeId: uuid.optional(), foodId: uuid.optional(), servings: z.number().positive() })).min(1) }).parse(req.body);
    return tx((c) => food.createMeal(c, a, b));
  });
  app.get('/api/meals', async (req) => { const a = await requireAccess(req); return many(db, `SELECT id, name FROM meals WHERE household_id=$1 ORDER BY name`, [a.actor.householdId]); });

  const Plan = z.object({ title: z.string().max(200).optional(), start: dt, end: dt, locked: z.boolean().optional(), flexibility: z.enum(['fixed', 'flexible']).optional(),
    mealId: uuid.optional(), recipeId: uuid.optional(), recipeServings: z.number().positive().optional(),
    items: z.array(z.object({ foodId: uuid.optional(), recipeId: uuid.optional(), servings: z.number().positive() })).optional(),
    people: z.array(z.object({ profileId: uuid, multiplier: z.number().min(0).optional(), overrides: z.array(Override).optional() })).min(1) });
  app.post('/api/meal-plans', async (req) => { const a = await requireAccess(req); const b = Plan.parse(req.body); return tx((c) => food.createMealPlan(c, a, b)); });
  app.get('/api/meal-plans/:id', async (req) => food.getMealPlan(db, await requireAccess(req), id(req)));
  app.patch('/api/meal-plans/:id/portions/:profileId', async (req) => {
    const b = z.object({ multiplier: z.number().min(0).optional(), overrides: z.array(Override).optional() }).parse(req.body);
    await food.setPortion(db, await requireAccess(req), id(req), uuid.parse((req.params as any).profileId), b);
    return { ok: true };
  });
  app.post('/api/meal-plans/:id/log', async (req) => {
    const a = await requireAccess(req);
    const b = z.object({ profileIds: z.array(uuid).optional() }).parse(req.body ?? {});
    return tx((c) => food.logPlannedMeal(c, a, id(req), b.profileIds));
  });
  app.post('/api/intake', async (req) => food.addIntake(db, await requireAccess(req), z.object({ profileId: uuid, foodId: uuid, servings: z.number().positive(), eatenAt: dt }).parse(req.body)));
  app.get('/api/intake', async (req) => { const q = z.object({ profileId: uuid, from: dt, to: dt }).parse(req.query); return food.intakeFor(db, await requireAccess(req), q.profileId, q.from, q.to); });
  app.get('/api/grocery', async (req) => { const q = z.object({ from: dt, to: dt }).parse(req.query); return food.groceryList(db, await requireAccess(req), q.from, q.to); });
  app.get('/api/profiles/:id/food-preferences', async (req) => food.getPreferences(db, await requireAccess(req), id(req)));
  app.put('/api/profiles/:id/food-preferences', async (req) => {
    const b = z.array(z.object({ kind: z.enum(['allergy', 'avoid', 'prefer']), term: z.string().min(1).max(60) })).parse(req.body);
    await food.setPreferences(db, await requireAccess(req), id(req), b);
    return { ok: true };
  });

  const Goal = z.object({ profileId: uuid, kind: z.enum(['weight_loss', 'weight_gain', 'strength', 'endurance', 'general_fitness', 'nutrition', 'custom']), title: z.string().min(1).max(200),
    isPrimary: z.boolean().optional(), status: z.enum(['active', 'paused', 'achieved', 'abandoned']).optional(),
    baseline: z.record(z.string(), z.unknown()).nullable().optional(), target: z.record(z.string(), z.unknown()).nullable().optional(), deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    availability: z.array(z.object({ weekday: z.number().int().min(1).max(7), start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) })).optional(),
    equipment: z.array(z.string().max(60)).optional(), preferences: z.record(z.string(), z.unknown()).optional(), constraints: z.string().max(2000).nullable().optional() });
  app.post('/api/goals', async (req) => goals.saveGoal(await requireAccess(req), Goal.parse(req.body)));
  app.put('/api/goals/:id', async (req) => goals.saveGoal(await requireAccess(req), Goal.parse(req.body), id(req)));
  app.get('/api/profiles/:id/goals', async (req) => goals.listGoals(db, await requireAccess(req), id(req)));
}
