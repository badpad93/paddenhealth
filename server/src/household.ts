import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one } from './db';
import { Access, CATEGORIES, Category, Level, can } from './authz';
import { badRequest, conflict, forbidden, notFound } from './errors';
import { hashPassword, sha256 } from './auth';
import { isValidZone } from './time';

export async function registerHousehold(c: PoolClient, input: { email: string; password: string; displayName: string; householdName: string; timeZone?: string }) {
  if (input.password.length < 10) throw badRequest('password must be at least 10 characters');
  const tz = input.timeZone ?? 'America/New_York';
  if (!isValidZone(tz)) throw badRequest('invalid time zone');
  const exists = await one(c, `SELECT 1 FROM users WHERE lower(email)=lower($1)`, [input.email]);
  if (exists) throw conflict('An account with that email already exists');
  const user = await one(c, `INSERT INTO users(email, password_hash) VALUES ($1,$2) RETURNING id`, [input.email.trim(), await hashPassword(input.password)]);
  const hh = await one(c, `INSERT INTO households(name) VALUES ($1) RETURNING id`, [input.householdName]);
  const p = await one(c, `INSERT INTO profiles(household_id, display_name, kind, role, user_id, time_zone) VALUES ($1,$2,'adult','admin',$3,$4) RETURNING id`,
    [hh!.id, input.displayName, user!.id, tz]);
  return { userId: user!.id as string, householdId: hh!.id as string, profileId: p!.id as string };
}

export async function listProfiles(db: Db, access: Access) {
  const rows = await many(db, `SELECT id, display_name, kind, role, time_zone, birth_date, color, (user_id IS NOT NULL) AS has_login
    FROM profiles WHERE household_id=$1 ORDER BY role='admin' DESC, kind, display_name`, [access.actor.householdId]);
  // Household members can see who is in the household; what they can open is governed by grants.
  return rows.map((r) => ({
    id: r.id, displayName: r.display_name, kind: r.kind, role: r.role, timeZone: r.time_zone, color: r.color,
    hasLogin: r.has_login, isMe: r.id === access.actor.profileId,
    birthDate: can(access, r.id, 'visits', 'view') ? r.birth_date : null,
    access: Object.fromEntries(CATEGORIES.map((cat) => [cat, can(access, r.id, cat, 'edit') ? 'edit' : can(access, r.id, cat, 'view') ? 'view' : null])),
  }));
}

export async function createProfile(db: Db, access: Access, input: { displayName: string; kind: 'adult' | 'managed'; timeZone?: string; birthDate?: string | null; color?: string }) {
  if (!access.actor.isAdmin) throw forbidden('Only the household admin can add profiles');
  const tz = input.timeZone ?? (await one(db, `SELECT time_zone FROM profiles WHERE id=$1`, [access.actor.profileId]))!.time_zone;
  if (!isValidZone(tz)) throw badRequest('invalid time zone');
  const p = await one(db, `INSERT INTO profiles(household_id, display_name, kind, time_zone, birth_date, color) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [access.actor.householdId, input.displayName, input.kind, tz, input.birthDate ?? null, input.color ?? null]);
  return { id: p!.id as string };
}

export async function createInvitation(db: Db, access: Access, profileId: string) {
  if (!access.actor.isAdmin) throw forbidden('Only the household admin can invite');
  const p = await one(db, `SELECT kind, user_id FROM profiles WHERE id=$1 AND household_id=$2`, [profileId, access.actor.householdId]);
  if (!p) throw notFound();
  if (p.kind !== 'adult' || p.user_id) throw badRequest('Only adult profiles without a login can be invited');
  const code = crypto.randomBytes(18).toString('base64url');
  await db.query(`INSERT INTO invitations(household_id, profile_id, code_hash) VALUES ($1,$2,$3)`, [access.actor.householdId, profileId, sha256(code)]);
  return { code };
}

export async function acceptInvitation(c: PoolClient, input: { code: string; email: string; password: string }) {
  if (input.password.length < 10) throw badRequest('password must be at least 10 characters');
  const inv = await one(c, `SELECT * FROM invitations WHERE code_hash=$1 AND accepted_at IS NULL FOR UPDATE`, [sha256(input.code)]);
  if (!inv) throw notFound();
  if (await one(c, `SELECT 1 FROM users WHERE lower(email)=lower($1)`, [input.email])) throw conflict('An account with that email already exists');
  const user = await one(c, `INSERT INTO users(email, password_hash) VALUES ($1,$2) RETURNING id`, [input.email.trim(), await hashPassword(input.password)]);
  await c.query(`UPDATE profiles SET user_id=$1 WHERE id=$2 AND user_id IS NULL`, [user!.id, inv.profile_id]);
  await c.query(`UPDATE invitations SET accepted_at=now() WHERE id=$1`, [inv.id]);
  return { userId: user!.id as string };
}

export async function listGrants(db: Db, access: Access) {
  const where = access.actor.isAdmin ? `household_id=$1` : `household_id=$1 AND (grantee_profile_id=$2 OR subject_profile_id=$2)`;
  const params = access.actor.isAdmin ? [access.actor.householdId] : [access.actor.householdId, access.actor.profileId];
  return many(db, `SELECT id, grantee_profile_id, subject_profile_id, category, level FROM access_grants WHERE ${where} ORDER BY created_at`, params);
}

/** The admin grants access by person, category and view/edit level. Adults may also share their own records. */
export async function setGrant(db: Db, access: Access, input: { granteeProfileId: string; subjectProfileId: string; category: Category | '*'; level: Level | null }) {
  const { actor } = access;
  if (!actor.isAdmin && input.subjectProfileId !== actor.profileId) throw forbidden('Only the admin can share records of other people');
  if (input.category !== '*' && !(CATEGORIES as readonly string[]).includes(input.category)) throw badRequest('unknown category');
  const g = await one(db, `SELECT kind FROM profiles WHERE id=$1 AND household_id=$2`, [input.granteeProfileId, actor.householdId]);
  const s = await one(db, `SELECT 1 FROM profiles WHERE id=$1 AND household_id=$2`, [input.subjectProfileId, actor.householdId]);
  if (!g || !s) throw notFound();
  if (g.kind !== 'adult') throw badRequest('Grants can only be given to adult members');
  if (input.level === null) {
    await db.query(`DELETE FROM access_grants WHERE grantee_profile_id=$1 AND subject_profile_id=$2 AND category=$3`, [input.granteeProfileId, input.subjectProfileId, input.category]);
    return;
  }
  await db.query(`INSERT INTO access_grants(household_id, grantee_profile_id, subject_profile_id, category, level) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (grantee_profile_id, subject_profile_id, category) DO UPDATE SET level=EXCLUDED.level`,
    [actor.householdId, input.granteeProfileId, input.subjectProfileId, input.category, input.level]);
}

export async function audit(db: Db, access: Access | null, action: string, target: string | null, allowed: boolean) {
  await db.query(`INSERT INTO audit_log(household_id, actor_profile, action, target, allowed) VALUES ($1,$2,$3,$4,$5)`,
    [access?.actor.householdId ?? null, access?.actor.profileId ?? null, action, target, allowed]).catch(() => {});
}
