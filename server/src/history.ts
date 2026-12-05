// Durable change history for imports, sync and planner revisions, with conflict-aware undo.
import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one } from './db';

export interface ChangeSetInput {
  householdId: string; kind: 'import' | 'sync' | 'planner' | 'manual' | 'undo';
  trigger?: string; reason?: string; idempotencyKey?: string; createdBy?: string | null; summary?: Record<string, unknown>;
}

/** Returns { id, existing } — `existing` means this idempotency key was already applied (safe retry). */
export async function openChangeSet(c: PoolClient, input: ChangeSetInput): Promise<{ id: string; existing: boolean }> {
  if (input.idempotencyKey) {
    const prior = await one(c, `SELECT id FROM change_sets WHERE household_id=$1 AND idempotency_key=$2`, [input.householdId, input.idempotencyKey]);
    if (prior) return { id: prior.id, existing: true };
  }
  const r = await one(c, `INSERT INTO change_sets (household_id, kind, trigger, reason, idempotency_key, created_by, summary)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (household_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
    [input.householdId, input.kind, input.trigger ?? null, input.reason ?? null, input.idempotencyKey ?? null, input.createdBy ?? null, input.summary ?? {}]);
  if (!r) {
    const prior = await one(c, `SELECT id FROM change_sets WHERE household_id=$1 AND idempotency_key=$2`, [input.householdId, input.idempotencyKey]);
    return { id: prior!.id, existing: true };
  }
  return { id: r.id, existing: false };
}

export async function record(c: Db, changeSetId: string, entity: string, entityId: string, op: 'insert' | 'update' | 'delete', before: unknown, after: unknown, versionAfter?: number | null) {
  await c.query(`INSERT INTO change_records (change_set_id, entity, entity_id, op, before, after, version_after) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [changeSetId, entity, entityId, op, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after), versionAfter ?? null]);
}

export async function setSummary(c: Db, changeSetId: string, summary: Record<string, unknown>) {
  await c.query(`UPDATE change_sets SET summary = summary || $2::jsonb WHERE id=$1`, [changeSetId, JSON.stringify(summary)]);
}

// Event fields the planner/sync may change and undo may restore.
const EVENT_RESTORE = ['title', 'start_at', 'end_at', 'status', 'flex_start', 'flex_end', 'manual_override'] as const;

export interface UndoConflict { entity: string; entityId: string; reason: string; current?: unknown }

/**
 * Undo a change set. Each record is reverted only if the entity is still exactly as the change left it
 * (version check). If a newer manual edit exists, the edit is preserved and reported as a conflict.
 */
export async function undoChangeSet(c: PoolClient, changeSetId: string, actorProfileId: string | null,
  hooks: { onEventRestored?: (eventId: string) => Promise<void>; entityHandlers?: Record<string, (rec: any) => Promise<UndoConflict | null>> } = {}) {
  const cs = await one(c, `SELECT * FROM change_sets WHERE id=$1 FOR UPDATE`, [changeSetId]);
  if (!cs) throw new Error('change set not found');
  if (cs.status === 'undone' || cs.status === 'partially_undone') return { alreadyUndone: true, conflicts: cs.undo_conflicts ?? [] };
  const recs = await many(c, `SELECT * FROM change_records WHERE change_set_id=$1 ORDER BY id DESC`, [changeSetId]);
  const conflicts: UndoConflict[] = [];
  const undoSet = await openChangeSet(c, { householdId: cs.household_id, kind: 'undo', trigger: `undo:${changeSetId}`, reason: `Undo of ${cs.kind} change`, createdBy: actorProfileId });
  for (const r of recs) {
    if (hooks.entityHandlers?.[r.entity]) {
      const conflict = await hooks.entityHandlers[r.entity](r);
      if (conflict) conflicts.push(conflict);
      continue;
    }
    if (r.entity !== 'events') continue;
    const cur = await one(c, `SELECT * FROM events WHERE id=$1 FOR UPDATE`, [r.entity_id]);
    if (!cur) { conflicts.push({ entity: 'events', entityId: r.entity_id, reason: 'deleted since' }); continue; }
    if (r.version_after !== null && cur.version !== r.version_after) {
      conflicts.push({ entity: 'events', entityId: r.entity_id, reason: 'edited after this change; your edit was kept', current: { title: cur.title, start_at: cur.start_at, end_at: cur.end_at } });
      continue;
    }
    if (r.op === 'insert') {
      await c.query(`UPDATE events SET status='cancelled', version=version+1, updated_at=now() WHERE id=$1`, [r.entity_id]);
    } else if (r.op === 'update') {
      const b = r.before;
      const sets = EVENT_RESTORE.filter((k) => k in b).map((k, i) => `${k} = $${i + 2}`);
      await c.query(`UPDATE events SET ${sets.join(', ')}, version=version+1, updated_at=now() WHERE id=$1`, [r.entity_id, ...EVENT_RESTORE.filter((k) => k in b).map((k) => b[k])]);
    }
    const after = await one(c, `SELECT version FROM events WHERE id=$1`, [r.entity_id]);
    await record(c, undoSet.id, 'events', r.entity_id, 'update', { version: cur.version }, { restored: true }, after!.version);
    await hooks.onEventRestored?.(r.entity_id);
  }
  await c.query(`UPDATE change_sets SET status=$2, undone_at=now(), undo_conflicts=$3 WHERE id=$1`, [changeSetId, conflicts.length ? 'partially_undone' : 'undone', JSON.stringify(conflicts)]);
  return { alreadyUndone: false, conflicts, undoChangeSetId: undoSet.id };
}

export async function listChangeSets(db: Db, householdId: string, limit = 50) {
  return many(db, `SELECT cs.id, cs.kind, cs.trigger, cs.reason, cs.status, cs.summary, cs.created_at, cs.undone_at, cs.undo_conflicts,
      (SELECT count(*) FROM change_records r WHERE r.change_set_id=cs.id) AS record_count
    FROM change_sets cs WHERE household_id=$1 ORDER BY created_at DESC LIMIT $2`, [householdId, limit]);
}
