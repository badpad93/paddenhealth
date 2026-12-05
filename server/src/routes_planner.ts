import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAccess } from './app';
import { assertCan } from './authz';
import * as planner from './planner';

const uuid = z.string().uuid();

export async function registerPlannerRoutes(app: FastifyInstance) {
  app.post('/api/planner/generate', async (req) => {
    const b = z.object({ profileId: uuid, weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), meals: z.boolean().optional() }).parse(req.body);
    return planner.generateWeek(await requireAccess(req), b.profileId, b.weekStart, { meals: b.meals });
  });
  /** "Replan now": re-checks the person's whole calendar (all types, regardless of the current view). */
  app.post('/api/planner/replan', async (req) => {
    const a = await requireAccess(req);
    const b = z.object({ profileId: uuid }).parse(req.body);
    assertCan(a, b.profileId, 'fitness', 'edit');
    return planner.replan(a.actor.householdId, [b.profileId], 'manual-replan', 'Replan requested', a.actor.profileId);
  });
  app.get('/api/planner/changes', async (req) => {
    const q = z.object({ profileId: uuid.optional() }).parse(req.query);
    return planner.plannerChanges(await requireAccess(req), q.profileId);
  });
  app.post('/api/planner/changes/:id/undo', async (req) => planner.undoPlannerChange(await requireAccess(req), uuid.parse((req.params as any).id)));
  app.get('/api/planner/conflicts', async (req) => planner.listPlannerConflicts(await requireAccess(req)));
  app.post('/api/planner/conflicts/:id/resolve', async (req) => {
    const b = z.object({ choice: z.string().min(1).max(20) }).parse(req.body);
    return planner.resolvePlannerConflict(await requireAccess(req), uuid.parse((req.params as any).id), b.choice);
  });
}
