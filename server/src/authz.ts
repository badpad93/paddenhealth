// Server-side authorization shared by every route (web and iPhone clients alike).
import type { Db } from './db';
import { many, one } from './db';
import { notFound } from './errors';

export const CATEGORIES = ['calendar', 'availability', 'visits', 'medications', 'measurements', 'fitness', 'nutrition'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Level = 'view' | 'edit';

export interface Actor {
  userId: string;
  profileId: string;
  householdId: string;
  isAdmin: boolean;
  displayName: string;
}

export interface Access {
  actor: Actor;
  householdProfileIds: string[];
  /** subjectProfileId -> category -> level */
  grants: Map<string, Map<string, Level>>;
}

export async function loadActor(db: Db, userId: string): Promise<Actor | null> {
  const p = await one(db, `SELECT id, household_id, role, display_name FROM profiles WHERE user_id=$1`, [userId]);
  if (!p) return null;
  return { userId, profileId: p.id, householdId: p.household_id, isAdmin: p.role === 'admin', displayName: p.display_name };
}

export async function loadAccess(db: Db, actor: Actor): Promise<Access> {
  const profiles = await many(db, `SELECT id FROM profiles WHERE household_id=$1`, [actor.householdId]);
  const rows = await many(db,
    `SELECT subject_profile_id, category, level FROM access_grants WHERE grantee_profile_id=$1 AND household_id=$2`,
    [actor.profileId, actor.householdId]);
  const grants = new Map<string, Map<string, Level>>();
  for (const r of rows) {
    if (!grants.has(r.subject_profile_id)) grants.set(r.subject_profile_id, new Map());
    grants.get(r.subject_profile_id)!.set(r.category, r.level);
  }
  return { actor, householdProfileIds: profiles.map((p) => p.id), grants };
}

const rank = (l: Level | undefined) => (l === 'edit' ? 2 : l === 'view' ? 1 : 0);

export function levelFor(access: Access, subjectId: string, category: Category): Level | undefined {
  const { actor } = access;
  if (!access.householdProfileIds.includes(subjectId)) return undefined;
  if (actor.isAdmin || subjectId === actor.profileId) return 'edit';
  const g = access.grants.get(subjectId);
  if (!g) return undefined;
  let best = g.get('*');
  const c = g.get(category);
  if (rank(c) > rank(best)) best = c;
  // Calendar access implies free/busy access.
  if (category === 'availability' && rank(g.get('calendar')) > rank(best)) best = g.get('calendar');
  return best;
}

export function can(access: Access, subjectId: string, category: Category, level: Level = 'view'): boolean {
  return rank(levelFor(access, subjectId, category)) >= rank(level);
}

/** Throws 404 (not 403) so that existence of a prohibited record is not disclosed. */
export function assertCan(access: Access, subjectId: string, category: Category, level: Level = 'view') {
  if (!can(access, subjectId, category, level)) throw notFound();
}

export function permittedProfiles(access: Access, category: Category, level: Level = 'view'): string[] {
  return access.householdProfileIds.filter((id) => can(access, id, category, level));
}
