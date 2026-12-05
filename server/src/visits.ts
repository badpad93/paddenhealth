import crypto from 'node:crypto';
import type { Db } from './db';
import { many, one } from './db';
import { Access, assertCan, can } from './authz';
import { badRequest, notFound } from './errors';
import { getStore } from './storage';

export const VISIT_ITEM_KINDS = ['question', 'note', 'diagnosis', 'instruction', 'referral', 'order', 'result', 'prescription', 'reminder'] as const;
export type VisitItemKind = (typeof VISIT_ITEM_KINDS)[number];
// Kinds that come from the clinician unless stated otherwise.
const CLINICIAN_DEFAULT: VisitItemKind[] = ['diagnosis', 'instruction', 'referral', 'order', 'result', 'prescription'];

export async function loadVisitForAccess(db: Db, access: Access, visitId: string, level: 'view' | 'edit' = 'view') {
  const v = await one(db, `SELECT * FROM visits WHERE id=$1`, [visitId]);
  if (!v || v.household_id !== access.actor.householdId) throw notFound();
  assertCan(access, v.subject_profile_id, 'visits', level);
  return v;
}

export async function getVisit(db: Db, access: Access, visitId: string) {
  const v = await loadVisitForAccess(db, access, visitId);
  const [items, tasks, attachments, followUps, event] = await Promise.all([
    many(db, `SELECT id, kind, origin, body, data, status, created_by, created_at FROM visit_items WHERE visit_id=$1 ORDER BY created_at, id`, [visitId]),
    many(db, `SELECT id, title, owner_profile_id, due_date, completed_at, event_id FROM visit_tasks WHERE visit_id=$1 ORDER BY due_date NULLS LAST, created_at`, [visitId]),
    many(db, `SELECT id, filename, content_type, size_bytes, created_at, uploaded_by, visit_item_id FROM attachments WHERE visit_id=$1 ORDER BY created_at`, [visitId]),
    many(db, `SELECT id, scheduled_start, provider, status FROM visits WHERE follow_up_of=$1 ORDER BY scheduled_start`, [visitId]),
    v.event_id ? one(db, `SELECT id, title, start_at, end_at, time_zone, status, version FROM events WHERE id=$1`, [v.event_id]) : null,
  ]);
  const followUpOf = v.follow_up_of ? await one(db, `SELECT id, scheduled_start, provider FROM visits WHERE id=$1`, [v.follow_up_of]) : null;
  return {
    id: v.id, subjectProfileId: v.subject_profile_id, provider: v.provider, specialty: v.specialty, location: v.location,
    scheduledStart: v.scheduled_start, status: v.status, version: v.version,
    canEdit: can(access, v.subject_profile_id, 'visits', 'edit'),
    event, items, tasks, attachments, followUps, followUpOf,
  };
}

export async function updateVisit(db: Db, access: Access, visitId: string, patch: { provider?: string | null; specialty?: string | null; location?: string | null; status?: string }) {
  await loadVisitForAccess(db, access, visitId, 'edit');
  await db.query(`UPDATE visits SET provider=COALESCE($2,provider), specialty=COALESCE($3,specialty), location=COALESCE($4,location),
    status=COALESCE($5,status), version=version+1, updated_at=now() WHERE id=$1`,
    [visitId, patch.provider ?? null, patch.specialty ?? null, patch.location ?? null, patch.status ?? null]);
}

export async function addVisitItem(db: Db, access: Access, visitId: string, input: { kind: VisitItemKind; body: string; origin?: 'family' | 'clinician'; data?: Record<string, unknown> }) {
  await loadVisitForAccess(db, access, visitId, 'edit');
  if (!input.body?.trim()) throw badRequest('body is required');
  const origin = input.origin ?? (CLINICIAN_DEFAULT.includes(input.kind) ? 'clinician' : 'family');
  // Prescriptions from a visit are proposals until a person confirms applying them to the medication list.
  const status = input.kind === 'prescription' ? 'proposed' : input.kind === 'question' ? 'open' : null;
  return one(db, `INSERT INTO visit_items (visit_id, kind, origin, body, data, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [visitId, input.kind, origin, input.body.trim(), input.data ?? {}, status, access.actor.profileId]);
}

export async function updateVisitItem(db: Db, access: Access, itemId: string, patch: { body?: string; status?: string; data?: Record<string, unknown> }) {
  const it = await one(db, `SELECT visit_id, kind FROM visit_items WHERE id=$1`, [itemId]);
  if (!it) throw notFound();
  await loadVisitForAccess(db, access, it.visit_id, 'edit');
  if (it.kind === 'prescription' && patch.status === 'applied') throw badRequest('use the confirm endpoint to apply a prescription');
  await db.query(`UPDATE visit_items SET body=COALESCE($2,body), status=COALESCE($3,status), data=COALESCE($4,data) WHERE id=$1`,
    [itemId, patch.body ?? null, patch.status ?? null, patch.data ?? null]);
}

export async function addVisitTask(db: Db, access: Access, visitId: string, input: { title: string; ownerProfileId?: string | null; dueDate?: string | null }) {
  await loadVisitForAccess(db, access, visitId, 'edit');
  if (input.ownerProfileId && !access.householdProfileIds.includes(input.ownerProfileId)) throw badRequest('unknown owner');
  return one(db, `INSERT INTO visit_tasks (visit_id, title, owner_profile_id, due_date) VALUES ($1,$2,$3,$4) RETURNING *`,
    [visitId, input.title, input.ownerProfileId ?? null, input.dueDate ?? null]);
}

export async function setTaskDone(db: Db, access: Access, taskId: string, done: boolean) {
  const t = await one(db, `SELECT visit_id FROM visit_tasks WHERE id=$1`, [taskId]);
  if (!t) throw notFound();
  await loadVisitForAccess(db, access, t.visit_id, 'edit');
  await db.query(`UPDATE visit_tasks SET completed_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id=$1`, [taskId, done]);
}

/** A patient's clinical history: only visits whose subject is this person (accompanying someone does not count). */
export async function patientHistory(db: Db, access: Access, profileId: string) {
  assertCan(access, profileId, 'visits', 'view');
  return many(db, `SELECT v.id, v.provider, v.specialty, v.scheduled_start, v.status, v.follow_up_of,
      (SELECT count(*) FROM visit_items i WHERE i.visit_id=v.id) AS item_count,
      (SELECT json_agg(json_build_object('kind', i.kind, 'body', i.body, 'status', i.status) ORDER BY i.created_at)
         FROM visit_items i WHERE i.visit_id=v.id AND i.kind IN ('diagnosis','prescription','result','instruction')) AS clinical
    FROM visits v WHERE v.subject_profile_id=$1 AND v.household_id=$2 ORDER BY v.scheduled_start DESC NULLS LAST`,
    [profileId, access.actor.householdId]);
}

const ALLOWED_TYPES = /^(application\/pdf|image\/(png|jpeg|heic|webp)|text\/plain|text\/csv|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/;

export async function addAttachment(db: Db, access: Access, visitId: string, file: { filename: string; contentType: string; bytes: Buffer; itemId?: string | null }) {
  const v = await loadVisitForAccess(db, access, visitId, 'edit');
  if (!ALLOWED_TYPES.test(file.contentType)) throw badRequest(`file type ${file.contentType} not accepted`);
  if (file.itemId && !(await one(db, `SELECT 1 FROM visit_items WHERE id=$1 AND visit_id=$2`, [file.itemId, visitId]))) throw badRequest('item is not part of this visit');
  const key = await getStore().put(file.bytes);
  const sha = crypto.createHash('sha256').update(file.bytes).digest('hex');
  return one(db, `INSERT INTO attachments (household_id, subject_profile_id, category, visit_id, filename, content_type, size_bytes, sha256, storage_key, uploaded_by, visit_item_id)
    VALUES ($1,$2,'visits',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, filename, content_type, size_bytes, sha256, created_at, visit_item_id`,
    [access.actor.householdId, v.subject_profile_id, visitId, file.filename.slice(0, 200), file.contentType, file.bytes.length, sha, key, access.actor.profileId, file.itemId ?? null]);
}

/** Authenticated download: authorization is checked against the attachment's subject on every request. */
export async function readAttachment(db: Db, access: Access, attachmentId: string) {
  const a = await one(db, `SELECT * FROM attachments WHERE id=$1`, [attachmentId]);
  if (!a || a.household_id !== access.actor.householdId) throw notFound();
  assertCan(access, a.subject_profile_id, a.category, 'view');
  return { meta: a, bytes: await getStore().get(a.storage_key) };
}
