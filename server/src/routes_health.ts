import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from './db';
import { requireAccess } from './app';
import { HttpError } from './errors';
import * as health from './health';
import * as imports from './imports';
import { METRICS } from './metrics';

const uuid = z.string().uuid();
const dt = z.string().datetime({ offset: true });

export async function registerHealthRoutes(app: FastifyInstance) {
  const db = getPool();

  app.get('/api/healthkit/coverage', async () => METRICS);
  app.get('/api/devices/visibility-notice', async (req) => health.visibilityNotice(db, await requireAccess(req)));
  app.post('/api/devices', async (req) => {
    const b = z.object({ deviceName: z.string().min(1).max(100), adminVisibilityAcknowledged: z.boolean(), simulated: z.boolean().optional() }).parse(req.body);
    return health.registerDevice(db, await requireAccess(req), b);
  });
  app.get('/api/devices', async (req) => {
    const q = z.object({ profileId: uuid.optional() }).parse(req.query);
    return health.deviceStatus(db, await requireAccess(req), q.profileId);
  });

  const Sample = z.object({
    uuid: z.string().min(1).max(100), type: z.string().min(1).max(120), kind: z.enum(['quantity', 'category', 'workout', 'record']).optional(),
    value: z.number().nullable().optional(), unit: z.string().max(40).nullable().optional(), valueText: z.string().max(500).nullable().optional(),
    payload: z.record(z.string(), z.unknown()).nullable().optional(), start: dt, end: dt, sourceName: z.string().max(200).nullable().optional(), sourceBundle: z.string().max(200).nullable().optional(),
  });
  const Batch = z.object({
    batchId: z.string().min(8).max(100), typeIdentifier: z.string().min(1).max(120), anchor: z.string().max(10000).nullable(),
    backfillComplete: z.boolean().optional(), samples: z.array(Sample).max(5000), deletedUuids: z.array(z.string().max(100)).max(5000).optional(), pendingUploads: z.number().int().min(0).optional(),
  });
  app.post('/api/devices/:id/batches', { bodyLimit: 20 * 1024 * 1024 }, async (req) => {
    return health.ingestBatch(await requireAccess(req), uuid.parse((req.params as any).id), Batch.parse(req.body));
  });
  app.post('/api/devices/:id/status', async (req) => {
    const b = z.object({ types: z.array(z.object({ typeIdentifier: z.string(), checkedAt: dt.optional(), pendingUploads: z.number().int().min(0).optional(), error: z.string().max(300).nullable().optional() })).max(200) }).parse(req.body);
    await health.reportStatus(db, await requireAccess(req), uuid.parse((req.params as any).id), b.types);
    return { ok: true };
  });

  app.post('/api/measurements', async (req) => {
    const b = z.object({ profileId: uuid, metric: z.string().min(1).max(120), value: z.number().nullable(), unit: z.string().max(40).nullable().optional(), valueText: z.string().max(500).nullable().optional(), start: dt, end: dt.optional() }).parse(req.body);
    return health.addManual(db, await requireAccess(req), b);
  });
  app.patch('/api/measurements/:id', async (req) => {
    const b = z.object({ value: z.number().nullable().optional(), unit: z.string().max(40).optional(), start: dt.optional() }).parse(req.body);
    await imports.editMeasurement(db, await requireAccess(req), uuid.parse((req.params as any).id), b);
    return { ok: true };
  });
  const Series = z.object({ profileId: uuid, metric: z.string().optional(), unit: z.string().optional(), source: z.string().optional(), from: dt.optional(), to: dt.optional(), limit: z.coerce.number().int().optional() });
  app.get('/api/measurements', async (req) => health.listMeasurements(db, await requireAccess(req), Series.parse(req.query)));
  app.get('/api/measurements/summary', async (req) => health.metricSummary(db, await requireAccess(req), z.object({ profileId: uuid }).parse(req.query).profileId));
  app.get('/api/measurements/trend', async (req) => health.trend(db, await requireAccess(req), Series.extend({ metric: z.string() }).parse(req.query)));
  app.get('/api/measurements/export', async (req, reply) => {
    const q = z.object({ profileId: uuid, format: z.enum(['csv', 'xlsx']).default('csv'), metric: z.string().optional(), from: dt.optional(), to: dt.optional() }).parse(req.query);
    const buf = await imports.exportMeasurements(db, await requireAccess(req), q.profileId, q.format, q);
    reply.header('Content-Type', q.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('Content-Disposition', `attachment; filename="measurements.${q.format}"`);
    return reply.send(buf);
  });

  app.get('/api/imports/template.csv', async (_req, reply) => reply.header('Content-Type', 'text/csv').header('Content-Disposition', 'attachment; filename="measurements-template.csv"').send(imports.templateCsv()));
  app.get('/api/imports/template.xlsx', async (_req, reply) => reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .header('Content-Disposition', 'attachment; filename="measurements-template.xlsx"').send(await imports.templateXlsx()));

  app.post('/api/imports/preview', { bodyLimit: 60 * 1024 * 1024 }, async (req) => {
    const a = await requireAccess(req);
    const fields: Record<string, string> = {};
    let file: { filename: string; bytes: Buffer } | null = null;
    for await (const part of req.parts({ limits: { fileSize: 60 * 1024 * 1024 } })) {
      if (part.type === 'file') file = { filename: part.filename, bytes: await part.toBuffer() };
      else fields[part.fieldname] = String(part.value);
    }
    if (!file) throw new HttpError(400, 'file required');
    const profileId = uuid.parse(fields.profileId);
    const mapping = fields.mapping ? z.object({
      columns: z.record(z.string(), z.string()).optional(), metric: z.string().optional(), unit: z.string().optional(),
      dateFormat: z.enum(['auto', 'MM/dd/yyyy', 'dd/MM/yyyy', 'yyyy-MM-dd']).optional(), timeZone: z.string().optional(),
    }).parse(JSON.parse(fields.mapping)) : undefined;
    return imports.preview(db, a, { profileId, filename: file.filename, bytes: file.bytes, mapping: mapping as any });
  });
  app.post('/api/imports/:id/commit', async (req) => {
    const b = z.object({ keepDuplicateRows: z.array(z.number().int()).optional() }).parse(req.body ?? {});
    return imports.commit(await requireAccess(req), uuid.parse((req.params as any).id), b);
  });
  app.post('/api/imports/:id/undo', async (req) => imports.undoImport(await requireAccess(req), uuid.parse((req.params as any).id)));
}
