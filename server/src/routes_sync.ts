import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, many, one } from './db';
import { config } from './config';
import { requireAccess } from './app';
import { can } from './authz';
import { HttpError, notFound } from './errors';
import { EVENT_TYPES } from './calendar';
import { apiFor, resolveConflict, syncSource } from './sync';
import { exchangeGoogleCode, googleAuthUrl } from './google';
import { scheduleConflicts } from './conflicts';
import { listChangeSets } from './history';

const uuid = z.string().uuid();
const OAUTH_COOKIE = 'fht_oauth_state';

export async function registerSyncRoutes(app: FastifyInstance) {
  const db = getPool();

  async function ownedSource(actorProfileId: string, householdId: string, sourceId: string) {
    // Only the connection's owner manages its calendars; the binding is to the owner's profile, not the profile on screen.
    const s = await one(db, `SELECT s.*, c.owner_profile_id, c.household_id, c.provider FROM calendar_sources s JOIN calendar_connections c ON c.id=s.connection_id WHERE s.id=$1`, [sourceId]);
    if (!s || s.household_id !== householdId || s.owner_profile_id !== actorProfileId) throw notFound();
    return s;
  }

  async function addSources(connectionId: string, provider: string, tokens: string | null) {
    const cals = await apiFor(provider).listCalendars({ connectionId, tokensEncrypted: tokens });
    for (const c of cals) {
      await db.query(`INSERT INTO calendar_sources (connection_id, external_calendar_id, name, access_role) VALUES ($1,$2,$3,$4)
        ON CONFLICT (connection_id, external_calendar_id) DO UPDATE SET name=EXCLUDED.name, access_role=EXCLUDED.access_role`, [connectionId, c.id, c.summary, c.accessRole]);
    }
  }

  app.get('/api/integrations/google', async (req) => {
    const a = await requireAccess(req);
    const conns = await many(db, `SELECT id, provider, account_label, status, last_error, created_at FROM calendar_connections WHERE owner_profile_id=$1 ORDER BY created_at`, [a.actor.profileId]);
    for (const c of conns) {
      c.fixture = c.provider === 'google_fixture';
      c.sources = await many(db, `SELECT id, external_calendar_id, name, access_role, selected, default_profile_id, default_type, last_checked_at, last_success_at, last_error
        FROM calendar_sources WHERE connection_id=$1 ORDER BY name`, [c.id]);
    }
    return { configured: !!(config.googleClientId && config.googleClientSecret && config.googleRedirectUri), fixtureAllowed: process.env.NODE_ENV !== 'production', connections: conns };
  });

  app.post('/api/integrations/google/connect', async (req, reply) => {
    await requireAccess(req);
    if (!config.googleClientId) throw new HttpError(400, 'Google OAuth is not configured (set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI)');
    const state = crypto.randomBytes(24).toString('base64url');
    reply.setCookie(OAUTH_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/api/integrations/google', maxAge: 600 });
    return { authUrl: googleAuthUrl(state) };
  });

  app.get('/api/integrations/google/callback', async (req, reply) => {
    const a = await requireAccess(req);
    const q = z.object({ code: z.string(), state: z.string() }).parse(req.query);
    const expected = req.cookies[OAUTH_COOKIE];
    if (!expected || expected.length !== q.state.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(q.state))) throw new HttpError(400, 'OAuth state mismatch');
    reply.clearCookie(OAUTH_COOKIE, { path: '/api/integrations/google' });
    const tokens = await exchangeGoogleCode(q.code);
    const c = await one(db, `INSERT INTO calendar_connections (household_id, owner_profile_id, provider, account_label, tokens_encrypted) VALUES ($1,$2,'google','Google account',$3) RETURNING id`,
      [a.actor.householdId, a.actor.profileId, tokens]);
    await addSources(c!.id, 'google', tokens);
    return reply.redirect('/#/integrations');
  });

  // Development/demo only: a clearly labeled simulated Google account backed by the in-memory fixture.
  app.post('/api/integrations/google/fixture', async (req) => {
    const a = await requireAccess(req);
    if (process.env.NODE_ENV === 'production') throw notFound();
    const c = await one(db, `INSERT INTO calendar_connections (household_id, owner_profile_id, provider, account_label) VALUES ($1,$2,'google_fixture','Simulated Google account (fixture)') RETURNING id`,
      [a.actor.householdId, a.actor.profileId]);
    await addSources(c!.id, 'google_fixture', null);
    return { id: c!.id };
  });

  const SourcePatch = z.object({ selected: z.boolean().optional(), defaultProfileId: uuid.nullable().optional(), defaultType: z.enum(EVENT_TYPES).optional() });
  app.patch('/api/calendar-sources/:id', async (req) => {
    const a = await requireAccess(req);
    const s = await ownedSource(a.actor.profileId, a.actor.householdId, uuid.parse((req.params as any).id));
    const b = SourcePatch.parse(req.body);
    if (b.defaultProfileId && !can(a, b.defaultProfileId, 'calendar', 'edit')) throw notFound();
    await db.query(`UPDATE calendar_sources SET selected=COALESCE($2,selected), default_profile_id=CASE WHEN $3::boolean THEN $4::uuid ELSE default_profile_id END,
      default_type=COALESCE($5,default_type) WHERE id=$1`, [s.id, b.selected ?? null, b.defaultProfileId !== undefined, b.defaultProfileId ?? null, b.defaultType ?? null]);
    return { ok: true };
  });

  app.post('/api/calendar-sources/:id/sync', async (req) => {
    const a = await requireAccess(req);
    const s = await ownedSource(a.actor.profileId, a.actor.householdId, uuid.parse((req.params as any).id));
    return syncSource(s.id);
  });

  /** Destinations the actor may send events to: their own selected, writable calendars. */
  app.get('/api/calendar-destinations', async (req) => {
    const a = await requireAccess(req);
    return many(db, `SELECT s.id, s.name FROM calendar_sources s JOIN calendar_connections c ON c.id=s.connection_id
      WHERE c.owner_profile_id=$1 AND s.selected AND s.access_role IN ('owner','writer') ORDER BY s.name`, [a.actor.profileId]);
  });

  app.get('/api/sync-conflicts', async (req) => {
    const a = await requireAccess(req);
    const rows = await many(db, `SELECT sc.id, sc.event_id, sc.base, sc.local, sc.remote, sc.created_at, s.name AS calendar, c.owner_profile_id
      FROM sync_conflicts sc JOIN calendar_links l ON l.id=sc.link_id JOIN calendar_sources s ON s.id=l.source_id JOIN calendar_connections c ON c.id=s.connection_id
      WHERE sc.household_id=$1 AND sc.status='open' ORDER BY sc.created_at`, [a.actor.householdId]);
    return rows.filter((r) => r.owner_profile_id === a.actor.profileId || a.actor.isAdmin);
  });
  app.post('/api/sync-conflicts/:id/resolve', async (req) => {
    const a = await requireAccess(req);
    const b = z.object({ resolution: z.enum(['keep_tracker', 'take_google']) }).parse(req.body);
    const id = uuid.parse((req.params as any).id);
    const cf = await one(db, `SELECT c.owner_profile_id FROM sync_conflicts sc JOIN calendar_links l ON l.id=sc.link_id JOIN calendar_sources s ON s.id=l.source_id JOIN calendar_connections c ON c.id=s.connection_id WHERE sc.id=$1 AND sc.household_id=$2`, [id, a.actor.householdId]);
    if (!cf || (cf.owner_profile_id !== a.actor.profileId && !a.actor.isAdmin)) throw notFound();
    if (!(await resolveConflict(id, a.actor.householdId, b.resolution))) throw notFound();
    return { ok: true };
  });

  app.get('/api/conflicts', async (req) => {
    const a = await requireAccess(req);
    const q = z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }).parse(req.query);
    return scheduleConflicts(db, a, new Date(q.from), new Date(q.to));
  });

  app.get('/api/history', async (req) => {
    const a = await requireAccess(req);
    if (!a.actor.isAdmin) {
      // Members see change sets they created.
      return many(db, `SELECT id, kind, trigger, reason, status, summary, created_at, undone_at, undo_conflicts FROM change_sets WHERE household_id=$1 AND created_by=$2 ORDER BY created_at DESC LIMIT 50`, [a.actor.householdId, a.actor.profileId]);
    }
    return listChangeSets(db, a.actor.householdId);
  });
}
