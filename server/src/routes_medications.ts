import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from './db';
import { requireAccess } from './app';
import { permittedProfiles } from './authz';
import * as meds from './medications';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Schedule = z.object({ effectiveFrom: date, dose: z.string().min(1).max(200), times: z.array(z.string().regex(/^\d{2}:\d{2}$/)).min(1).max(12),
  daysOfWeek: z.array(z.number().int().min(1).max(7)).nullable().optional(), reminders: z.boolean().optional(), reason: z.string().max(500).nullable().optional() });
const Fields = {
  name: z.string().min(1).max(200), strength: z.string().max(100).nullable().optional(), form: z.string().max(100).nullable().optional(),
  instructions: z.string().max(5000).nullable().optional(), prescriber: z.string().max(200).nullable().optional(), pharmacy: z.string().max(200).nullable().optional(),
  refillsRemaining: z.number().int().min(0).nullable().optional(), supplyDays: z.number().int().min(1).max(366).nullable().optional(),
};

export async function registerMedicationRoutes(app: FastifyInstance) {
  const db = getPool();
  const id = (req: any) => uuid.parse(req.params.id);
  app.get('/api/profiles/:id/medications', async (req) => meds.listMedications(db, await requireAccess(req), id(req)));
  app.post('/api/medications', async (req) => {
    const b = z.object({ profileId: uuid, ...Fields, startedOn: date.nullable().optional(), schedule: Schedule.optional() }).parse(req.body);
    return meds.createMedication(await requireAccess(req), b);
  });
  app.get('/api/medications/:id', async (req) => meds.getMedication(db, await requireAccess(req), id(req)));
  app.post('/api/medications/:id/schedules', async (req) => meds.reviseSchedule(await requireAccess(req), id(req), Schedule.parse(req.body)));
  app.post('/api/medications/:id/refills', async (req) => {
    const b = z.object({ filledOn: date, refillsRemaining: z.number().int().min(0).nullable().optional(), supplyDays: z.number().int().min(1).max(366).nullable().optional() }).parse(req.body);
    return meds.recordRefill(await requireAccess(req), id(req), b);
  });
  app.post('/api/medications/:id/stop', async (req) => {
    const b = z.object({ stoppedOn: date, reason: z.string().max(500).nullable().optional() }).parse(req.body);
    return meds.stopMedication(await requireAccess(req), id(req), b.stoppedOn, b.reason ?? null);
  });
  app.get('/api/export/medications.json', async (req) => {
    const a = await requireAccess(req);
    const out = [];
    for (const pid of permittedProfiles(a, 'medications')) for (const m of await meds.listMedications(db, a, pid)) out.push(await meds.getMedication(db, a, m.id));
    return { exportedAt: new Date().toISOString(), medications: out };
  });
  /** The human confirmation step for a prescription recorded at a visit. */
  app.post('/api/visit-items/:id/apply', async (req) => {
    const b = z.object({ action: z.enum(['start', 'change', 'stop']), medicationId: uuid.optional(), ...Fields, name: Fields.name.optional(),
      schedule: Schedule.optional(), stoppedOn: date.optional() }).parse(req.body);
    return meds.applyPrescription(await requireAccess(req), id(req), b);
  });
}
