import { registerMedicationRoutes } from './routes_medications';
import * as meds from './medications';
import { afterScheduleChange, type ReplanResult } from './planner';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { explainDbError, getPool, many, one, tx } from './db';
import { config, settingsReport } from './config';
import { requireAccess, SESSION_COOKIE, tokenFrom } from './app';
import { createSession, destroySession, verifyPassword } from './auth';
import { can, permittedProfiles } from './authz';
import { HttpError, notFound } from './errors';
import * as hh from './household';
import * as cal from './calendar';
import * as visits from './visits';
import { csvRow } from './util';
import { registerSyncRoutes } from './routes_sync';
import { registerHealthRoutes } from './routes_health';
import { registerFoodRoutes } from './routes_food';
import { registerPlannerRoutes } from './routes_planner';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const csvList = (v: unknown) => (typeof v === 'string' && v ? v.split(',') : Array.isArray(v) ? v : []);

function setSessionCookie(reply: any, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/', maxAge: config.sessionDays * 86400,
  });
}

export async function registerRoutes(app: FastifyInstance) {
  // Health check for the hosting platform: process up and database reachable. Reveals nothing else.
  app.get('/api/health', async (_req, reply) => {
    try {
      const r = await getPool().query(`SELECT to_regclass('public.households') IS NOT NULL AS ready`);
      if (!r.rows[0].ready) return reply.status(503).send({ ok: false, reason: 'database tables have not been created', ...settingsReport() });
      return { ok: true, ...settingsReport() };
    } catch (e) { return reply.status(503).send({ ok: false, reason: explainDbError(e), ...settingsReport() }); }
  });

  const db = getPool();


  // ---------- Authentication ----------
  const Register = z.object({
    email: z.string().email(), password: z.string().min(10).max(200), displayName: z.string().min(1).max(80),
    householdName: z.string().min(1).max(80), timeZone: z.string().optional(),
  });
  app.post('/api/auth/register', async (req, reply) => {
    const body = Register.parse(req.body);
    const r = await tx((c) => hh.registerHousehold(c, body));
    const token = await createSession(db, r.userId, 'web');
    setSessionCookie(reply, token);
    return { profileId: r.profileId };
  });

  const Login = z.object({ email: z.string(), password: z.string(), client: z.enum(['web', 'ios']).optional() });
  app.post('/api/auth/login', async (req, reply) => {
    const body = Login.parse(req.body);
    const u = await one(db, `SELECT id, password_hash FROM users WHERE lower(email)=lower($1)`, [body.email]);
    const ok = u ? await verifyPassword(body.password, u.password_hash) : await verifyPassword(body.password, 'scrypt$16384$8$1$AAAA$AAAA').catch(() => false);
    if (!u || !ok) throw new HttpError(401, 'Email or password is incorrect');
    const token = await createSession(db, u.id, body.client ?? 'web');
    if (body.client === 'ios') return { token }; // iPhone client stores the bearer token in the Keychain
    setSessionCookie(reply, token);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const { token } = tokenFrom(req);
    if (token) await destroySession(db, token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  const Accept = z.object({ code: z.string().min(10), email: z.string().email(), password: z.string().min(10).max(200) });
  app.post('/api/auth/accept-invite', async (req, reply) => {
    const body = Accept.parse(req.body);
    const r = await tx((c) => hh.acceptInvitation(c, body));
    setSessionCookie(reply, await createSession(db, r.userId, 'web'));
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const a = await requireAccess(req);
    return { profileId: a.actor.profileId, displayName: a.actor.displayName, isAdmin: a.actor.isAdmin, householdId: a.actor.householdId };
  });

  // ---------- Profiles, invitations, grants ----------
  app.get('/api/profiles', async (req) => hh.listProfiles(db, await requireAccess(req)));
  const NewProfile = z.object({ displayName: z.string().min(1).max(80), kind: z.enum(['adult', 'managed']), timeZone: z.string().optional(), birthDate: isoDate.nullable().optional(), color: z.string().max(20).optional() });
  app.post('/api/profiles', async (req) => hh.createProfile(db, await requireAccess(req), NewProfile.parse(req.body)));
  app.post('/api/profiles/:id/invite', async (req) => hh.createInvitation(db, await requireAccess(req), uuid.parse((req.params as any).id)));

  app.get('/api/grants', async (req) => hh.listGrants(db, await requireAccess(req)));
  const Grant = z.object({ granteeProfileId: uuid, subjectProfileId: uuid, category: z.string(), level: z.enum(['view', 'edit']).nullable() });
  app.put('/api/grants', async (req) => { await hh.setGrant(db, await requireAccess(req), Grant.parse(req.body) as any); return { ok: true }; });

  // ---------- Calendar ----------
  const EventQuery = z.object({
    from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }),
    person: z.preprocess(csvList, z.array(uuid)).optional(), type: z.preprocess(csvList, z.array(z.string())).optional(),
  });
  app.get('/api/events', async (req) => {
    const a = await requireAccess(req);
    const q = EventQuery.parse(req.query);
    return cal.listEvents(db, a, { from: new Date(q.from), to: new Date(q.to), personIds: q.person, types: q.type });
  });

  const NewEvent = z.object({
    type: z.enum(cal.EVENT_TYPES), title: z.string().min(1).max(200),
    start: z.string().datetime({ offset: true }), end: z.string().datetime({ offset: true }),
    timeZone: z.string().optional(), allDay: z.boolean().optional(), location: z.string().max(300).nullable().optional(),
    notes: z.string().max(5000).nullable().optional(), subjectProfileId: uuid.nullable().optional(), participantIds: z.array(uuid).optional(),
    flexibility: z.enum(['fixed', 'flexible']).optional(), flexWindow: z.enum(['same_day', 'week', 'custom']).optional(),
    flexStart: isoDate.optional(), flexEnd: isoDate.optional(), rrule: z.string().max(500).nullable().optional(), locked: z.boolean().optional(),
    syncDestination: uuid.nullable().optional(), externalTitle: z.string().max(100).nullable().optional(),
    visit: z.object({ provider: z.string().max(200).optional(), specialty: z.string().max(100).optional(), location: z.string().max(300).optional(), followUpOf: uuid.optional() }).optional(),
  });
  app.post('/api/events', async (req) => {
    const a = await requireAccess(req);
    const body = NewEvent.parse(req.body);
    const r = await tx((c) => cal.createEvent(c, a, body));
    return withReplan(r, await afterScheduleChange(a.actor.householdId, [r.eventId], 'event-created', `New event “${body.title}”`, a.actor.profileId));
  });

  app.get('/api/events/:id', async (req) => {
    const a = await requireAccess(req);
    const { eventId } = cal.parseOccurrenceId((req.params as any).id);
    uuid.parse(eventId);
    return cal.occurrenceView(a, await cal.getVisibleEvent(db, a, eventId));
  });

  const PatchEvent = z.object({
    title: z.string().min(1).max(200).optional(), start: z.string().datetime({ offset: true }).optional(), end: z.string().datetime({ offset: true }).optional(),
    location: z.string().max(300).nullable().optional(), notes: z.string().max(5000).nullable().optional(), type: z.enum(cal.EVENT_TYPES).optional(),
    flexibility: z.enum(['fixed', 'flexible']).optional(), flexWindow: z.enum(['same_day', 'week', 'custom']).optional(),
    flexStart: isoDate.optional(), flexEnd: isoDate.optional(), participantIds: z.array(uuid).optional(), rrule: z.string().max(500).nullable().optional(),
    locked: z.boolean().optional(), completed: z.boolean().optional(), status: z.enum(['confirmed', 'cancelled']).optional(),
    syncDestination: uuid.nullable().optional(), externalTitle: z.string().max(100).nullable().optional(),
    scope: z.enum(['occurrence', 'series']).optional(), expectedVersion: z.number().int().optional(),
  });
  app.patch('/api/events/:id', async (req) => {
    const a = await requireAccess(req);
    const { scope, expectedVersion, ...patch } = PatchEvent.parse(req.body);
    const id = (req.params as any).id as string;
    uuid.parse(cal.parseOccurrenceId(id).eventId);
    const r: any = await tx((c) => cal.updateEvent(c, a, id, patch, { scope, expectedVersion }));
    const touched = [cal.parseOccurrenceId(id).eventId, ...(r?.eventId ? [r.eventId] : []), ...(r?.id && typeof r.id === 'string' ? [cal.parseOccurrenceId(r.id).eventId] : [])];
    return withReplan(r, await afterScheduleChange(a.actor.householdId, touched, 'event-edited', 'A calendar event changed', a.actor.profileId));
  });

  app.get('/api/availability', async (req) => {
    const a = await requireAccess(req);
    const q = z.object({ person: z.preprocess(csvList, z.array(uuid)), from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }).parse(req.query);
    return cal.availability(db, a, q.person, new Date(q.from), new Date(q.to));
  });

  app.get('/api/views', async (req) => {
    const a = await requireAccess(req);
    return many(db, `SELECT id, name, person_ids, types FROM saved_views WHERE profile_id=$1 ORDER BY name`, [a.actor.profileId]);
  });
  app.post('/api/views', async (req) => {
    const a = await requireAccess(req);
    const b = z.object({ name: z.string().min(1).max(60), personIds: z.array(uuid), types: z.array(z.enum(cal.EVENT_TYPES)) }).parse(req.body);
    return one(db, `INSERT INTO saved_views(profile_id, name, person_ids, types) VALUES ($1,$2,$3,$4) RETURNING id`, [a.actor.profileId, b.name, b.personIds, b.types]);
  });
  app.delete('/api/views/:id', async (req) => {
    const a = await requireAccess(req);
    await db.query(`DELETE FROM saved_views WHERE id=$1 AND profile_id=$2`, [uuid.parse((req.params as any).id), a.actor.profileId]);
    return { ok: true };
  });

  // ---------- Visits ----------
  app.get('/api/visits/:id', async (req) => visits.getVisit(db, await requireAccess(req), uuid.parse((req.params as any).id)));
  app.patch('/api/visits/:id', async (req) => {
    const b = z.object({ provider: z.string().max(200).nullable().optional(), specialty: z.string().max(100).nullable().optional(), location: z.string().max(300).nullable().optional(), status: z.enum(['scheduled', 'completed', 'cancelled']).optional() }).parse(req.body);
    await visits.updateVisit(db, await requireAccess(req), uuid.parse((req.params as any).id), b);
    return { ok: true };
  });
  const NewItem = z.object({ kind: z.enum(visits.VISIT_ITEM_KINDS), body: z.string().min(1).max(10000), origin: z.enum(['family', 'clinician']).optional(), data: z.record(z.string(), z.unknown()).optional() });
  app.post('/api/visits/:id/items', async (req) => visits.addVisitItem(db, await requireAccess(req), uuid.parse((req.params as any).id), NewItem.parse(req.body)));
  app.patch('/api/visit-items/:id', async (req) => {
    const b = z.object({ body: z.string().min(1).max(10000).optional(), status: z.string().max(20).optional(), data: z.record(z.string(), z.unknown()).optional() }).parse(req.body);
    await visits.updateVisitItem(db, await requireAccess(req), uuid.parse((req.params as any).id), b);
    return { ok: true };
  });
  app.post('/api/visits/:id/tasks', async (req) => {
    const b = z.object({ title: z.string().min(1).max(200), ownerProfileId: uuid.nullable().optional(), dueDate: isoDate.nullable().optional() }).parse(req.body);
    return visits.addVisitTask(db, await requireAccess(req), uuid.parse((req.params as any).id), b);
  });
  app.patch('/api/visit-tasks/:id', async (req) => {
    const b = z.object({ done: z.boolean() }).parse(req.body);
    await visits.setTaskDone(db, await requireAccess(req), uuid.parse((req.params as any).id), b.done);
    return { ok: true };
  });
  app.post('/api/visits/:id/attachments', async (req) => {
    const a = await requireAccess(req);
    const visitId = uuid.parse((req.params as any).id);
    const file = await req.file();
    if (!file) throw new HttpError(400, 'file required');
    const bytes = await file.toBuffer();
    const itemId = z.object({ itemId: uuid.optional() }).parse(req.query).itemId ?? null;
    return visits.addAttachment(db, a, visitId, { filename: file.filename, contentType: file.mimetype, bytes, itemId });
  });
  app.get('/api/attachments/:id', async (req, reply) => {
    const a = await requireAccess(req);
    const id = uuid.parse((req.params as any).id);
    try {
      const { meta, bytes } = await visits.readAttachment(db, a, id);
      await hh.audit(db, a, 'attachment.download', id, true);
      reply.header('Content-Type', meta.content_type);
      reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(meta.filename)}"`);
      return reply.send(bytes);
    } catch (e) {
      await hh.audit(db, a, 'attachment.download', id, false);
      throw e;
    }
  });
  app.get('/api/profiles/:id/visits', async (req) => visits.patientHistory(db, await requireAccess(req), uuid.parse((req.params as any).id)));

  // ---------- Search (permission-filtered) ----------
  app.get('/api/search', async (req) => {
    const a = await requireAccess(req);
    const q = z.object({ q: z.string().min(2).max(100) }).parse(req.query).q;
    const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    const calendarProfiles = permittedProfiles(a, 'calendar');
    const visitProfiles = permittedProfiles(a, 'visits');
    const events = (await many(db, `SELECT DISTINCT e.id FROM events e JOIN event_participants ep ON ep.event_id=e.id
        WHERE e.household_id=$1 AND ep.profile_id = ANY($2) AND e.title ILIKE $3 AND e.status='confirmed' LIMIT 50`,
      [a.actor.householdId, calendarProfiles, like]));
    const evs = [];
    for (const r of events) evs.push(cal.occurrenceView(a, (await cal.getEventRow(db, r.id))!));
    const items = await many(db, `SELECT i.id, i.kind, i.body, v.id AS visit_id, v.subject_profile_id FROM visit_items i JOIN visits v ON v.id=i.visit_id
        WHERE v.household_id=$1 AND v.subject_profile_id = ANY($2) AND (i.body ILIKE $3) LIMIT 50`, [a.actor.householdId, visitProfiles, like]);
    const vs = await many(db, `SELECT id, provider, specialty, subject_profile_id, scheduled_start FROM visits
        WHERE household_id=$1 AND subject_profile_id = ANY($2) AND (provider ILIKE $3 OR specialty ILIKE $3) LIMIT 50`, [a.actor.householdId, visitProfiles, like]);
    // Titles of medication events the actor cannot see are redacted by occurrenceView; drop those that only matched on hidden text.
    const medications = await many(db, `SELECT id, name, strength, status, profile_id FROM medications WHERE household_id=$1 AND profile_id = ANY($2) AND name ILIKE $3 LIMIT 50`,
      [a.actor.householdId, permittedProfiles(a, 'medications'), like]);
    return { events: evs.filter((e) => e.title.toLowerCase().includes(q.toLowerCase())), visitItems: items, visits: vs, medications };
  });

  // ---------- Notifications (permission-filtered) ----------
  app.get('/api/notifications', async (req) => {
    const a = await requireAccess(req);
    const now = new Date();
    const upcoming = await cal.listEvents(db, a, { from: now, to: new Date(+now + 48 * 3600e3), personIds: [a.actor.profileId] });
    const visitProfiles = permittedProfiles(a, 'visits');
    const tasks = await many(db, `SELECT t.id, t.title, t.due_date, t.visit_id FROM visit_tasks t JOIN visits v ON v.id=t.visit_id
        WHERE v.household_id=$1 AND t.completed_at IS NULL AND (t.owner_profile_id=$2) AND v.subject_profile_id = ANY($3)
        ORDER BY t.due_date NULLS LAST`, [a.actor.householdId, a.actor.profileId, visitProfiles]);
    const refills = await meds.refillsDue(db, a);
    return { upcoming, tasks, refills };
  });

  // ---------- Exports (permission-filtered) ----------
  app.get('/api/export/calendar.csv', async (req, reply) => {
    const a = await requireAccess(req);
    const q = EventQuery.parse(req.query);
    const occ = await cal.listEvents(db, a, { from: new Date(q.from), to: new Date(q.to), personIds: q.person, types: q.type });
    const profiles = new Map((await hh.listProfiles(db, a)).map((p) => [p.id, p.displayName]));
    const lines = [csvRow(['id', 'type', 'title', 'start', 'end', 'time_zone', 'flexibility', 'people'])];
    for (const o of occ) lines.push(csvRow([o.id, o.type, o.title, o.start, o.end, o.timeZone, o.flexibility, o.participants.map((p) => profiles.get(p.profileId)).join('; ')]));
    await hh.audit(db, a, 'export.calendar', null, true);
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="calendar.csv"');
    return lines.join('\r\n') + '\r\n';
  });
  app.get('/api/export/visits.json', async (req) => {
    const a = await requireAccess(req);
    const q = z.object({ person: z.preprocess(csvList, z.array(uuid)).optional() }).parse(req.query);
    const allowed = permittedProfiles(a, 'visits');
    const ids = q.person?.length ? q.person.filter((p) => allowed.includes(p)) : allowed;
    const out = [];
    for (const pid of ids) {
      const hist = await visits.patientHistory(db, a, pid);
      for (const v of hist) out.push(await visits.getVisit(db, a, v.id));
    }
    await hh.audit(db, a, 'export.visits', null, true);
    return { exportedAt: new Date().toISOString(), visits: out };
  });

  await registerSyncRoutes(app);
  await registerHealthRoutes(app);
  await registerFoodRoutes(app);
  await registerPlannerRoutes(app);
  await registerMedicationRoutes(app);
  void can; void notFound;
}

/** Attach planner moves/conflicts to a response only when the planner actually did something. */
function withReplan<T>(r: T, rp: ReplanResult | null): T {
  if (rp && (rp.moved.length || rp.conflicts.length) && r && typeof r === 'object') return { ...(r as any), replan: rp };
  return r;
}
