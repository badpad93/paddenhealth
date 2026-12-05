import type { Db } from './db';
import { many, one, tx } from './db';
import { Access, assertCan } from './authz';
import { notFound } from './errors';

export interface GoalInput {
  profileId: string; kind: string; title: string; isPrimary?: boolean; status?: string;
  baseline?: Record<string, unknown> | null; target?: Record<string, unknown> | null; deadline?: string | null;
  availability?: { weekday: number; start: string; end: string }[]; equipment?: string[];
  preferences?: Record<string, unknown>; constraints?: string | null;
}

/** Several active goals per person; marking one primary demotes the previous primary in the same transaction. */
export async function saveGoal(access: Access, input: GoalInput, id?: string) {
  assertCan(access, input.profileId, 'fitness', 'edit');
  return tx(async (c) => {
    if (input.isPrimary) await c.query(`UPDATE goals SET is_primary=false WHERE profile_id=$1 AND is_primary AND ($2::uuid IS NULL OR id <> $2)`, [input.profileId, id ?? null]);
    const vals = [access.actor.householdId, input.profileId, input.kind, input.title, !!input.isPrimary, input.status ?? 'active', input.baseline ?? null, input.target ?? null,
      input.deadline ?? null, JSON.stringify(input.availability ?? []), input.equipment ?? [], input.preferences ?? {}, input.constraints ?? null];
    if (id) {
      const cur = await one(c, `SELECT profile_id FROM goals WHERE id=$1 AND household_id=$2`, [id, access.actor.householdId]);
      if (!cur || cur.profile_id !== input.profileId) throw notFound();
      await c.query(`UPDATE goals SET kind=$3, title=$4, is_primary=$5, status=$6, baseline=$7, target=$8, deadline=$9, availability=$10, equipment=$11, preferences=$12, constraints=$13, updated_at=now()
        WHERE id=$14`, [...vals, id]);
      return { id };
    }
    const g = await one(c, `INSERT INTO goals (household_id, profile_id, kind, title, is_primary, status, baseline, target, deadline, availability, equipment, preferences, constraints)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`, vals);
    return { id: g!.id as string };
  });
}

export async function listGoals(db: Db, access: Access, profileId: string) {
  assertCan(access, profileId, 'fitness', 'view');
  return many(db, `SELECT * FROM goals WHERE profile_id=$1 ORDER BY is_primary DESC, status, created_at`, [profileId]);
}
