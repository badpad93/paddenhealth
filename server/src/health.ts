import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one, tx } from './db';
import { Access, assertCan, can, permittedProfiles } from './authz';
import { badRequest, notFound } from './errors';
import { openChangeSet, setSummary } from './history';
import { metricLabel, METRICS, resolveMetric } from './metrics';

export const ADMIN_VISIBILITY_NOTICE = (adminName: string, isSelfAdmin: boolean) => isSelfAdmin
  ? 'You are the household admin. Health data from this phone is stored under your own profile.'
  : `Before you connect: ${adminName}, the household admin, can see all health data imported into this household, including everything this phone uploads. ` +
    'Other adults see it only if you or the admin share it with them. Data from this phone is always stored under your own profile.';

export async function visibilityNotice(db: Db, access: Access) {
  const admin = await one(db, `SELECT display_name, id FROM profiles WHERE household_id=$1 AND role='admin' LIMIT 1`, [access.actor.householdId]);
  return { text: ADMIN_VISIBILITY_NOTICE(admin?.display_name ?? 'The admin', admin?.id === access.actor.profileId), adminProfileId: admin?.id };
}

export async function registerDevice(db: Db, access: Access, input: { deviceName: string; adminVisibilityAcknowledged: boolean; simulated?: boolean }) {
  if (!input.adminVisibilityAcknowledged) throw badRequest('Please read and acknowledge who can see your health data before connecting', await visibilityNotice(db, access));
  // Bound to the caller's own profile; there is no way to pass a different profile.
  const d = await one(db, `INSERT INTO device_connections (household_id, owner_profile_id, device_name, simulated, admin_visibility_ack_at)
    VALUES ($1,$2,$3,$4, now()) RETURNING id, owner_profile_id, device_name, simulated, created_at`,
    [access.actor.householdId, access.actor.profileId, input.deviceName, !!input.simulated]);
  return d!;
}

async function ownDevice(db: Db, access: Access, deviceId: string) {
  const d = await one(db, `SELECT * FROM device_connections WHERE id=$1 AND revoked_at IS NULL`, [deviceId]);
  if (!d || d.household_id !== access.actor.householdId || d.owner_profile_id !== access.actor.profileId) throw notFound();
  return d;
}

export interface SampleIn {
  uuid: string; type: string; kind?: 'quantity' | 'category' | 'workout' | 'record';
  value?: number | null; unit?: string | null; valueText?: string | null; payload?: Record<string, unknown> | null;
  start: string; end: string; sourceName?: string | null; sourceBundle?: string | null;
}
export interface BatchIn {
  batchId: string; typeIdentifier: string; anchor: string | null; backfillComplete?: boolean;
  samples: SampleIn[]; deletedUuids?: string[]; pendingUploads?: number;
}

export const contentKey = (metric: string, start: string, end: string, value: unknown, unit: unknown, source: unknown, text?: unknown) =>
  crypto.createHash('sha256').update([metric, new Date(start).toISOString(), new Date(end).toISOString(), value ?? '', unit ?? '', source ?? '', text ?? ''].join('|')).digest('hex').slice(0, 40);

function validSample(s: SampleIn) {
  if (!s.uuid || !s.type) return 'missing uuid/type';
  if (isNaN(Date.parse(s.start)) || isNaN(Date.parse(s.end))) return 'bad timestamps';
  if (s.value !== undefined && s.value !== null && !Number.isFinite(s.value)) return 'non-finite value';
  return null;
}

/**
 * Store one HealthKit batch for one type. Idempotent on batchId: a replay after a dropped connection returns
 * the original result. Samples, deletions and the anchor are committed in one transaction, so the checkpoint
 * only advances once the data is durable.
 */
export async function ingestBatch(access: Access, deviceId: string, b: BatchIn) {
  return tx(async (c) => {
    const d = await ownDevice(c, access, deviceId);
    for (const s of b.samples) { const e = validSample(s); if (e) throw badRequest(`invalid sample ${s.uuid ?? '?'}: ${e}`); }
    const cs = await openChangeSet(c, { householdId: d.household_id, kind: 'import', trigger: `healthkit:${b.typeIdentifier}`, reason: `iPhone sync (${d.device_name})`,
      idempotencyKey: `hk:${deviceId}:${b.batchId}`, createdBy: d.owner_profile_id });
    if (cs.existing) {
      const prior = await one(c, `SELECT summary FROM change_sets WHERE id=$1`, [cs.id]);
      return { ...prior!.summary, replay: true };
    }
    const profileId = d.owner_profile_id; // owner is the device's owner, never a request field
    let inserted = 0, duplicates = 0, deleted = 0;
    let latest: Date | null = null;
    for (const s of b.samples) {
      const m = resolveMetric(s.type);
      const kind = s.kind ?? m.kind;
      const r = await c.query(`INSERT INTO measurements (household_id, profile_id, metric, kind, value, unit, value_text, payload, start_at, end_at,
          source_name, source_bundle, origin, device_connection_id, external_id, dedupe_key, content_key, change_set_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'healthkit',$13,$14,$15,$16,$17)
        ON CONFLICT (profile_id, dedupe_key) DO NOTHING`,
        [d.household_id, profileId, m.id, kind, s.value ?? null, s.unit ?? null, s.valueText ?? null, s.payload ?? null, s.start, s.end,
          s.sourceName ?? null, s.sourceBundle ?? null, deviceId, s.uuid, `hk:${s.uuid}`, contentKey(m.id, s.start, s.end, s.value, s.unit, s.sourceName, s.valueText), cs.id]);
      if (r.rowCount) inserted += 1; else duplicates += 1;
      const end = new Date(s.end);
      if (!latest || end > latest) latest = end;
    }
    for (const u of b.deletedUuids ?? []) {
      const r = await c.query(`UPDATE measurements SET deleted_at=now(), version=version+1 WHERE profile_id=$1 AND dedupe_key=$2 AND deleted_at IS NULL`, [profileId, `hk:${u}`]);
      deleted += r.rowCount ?? 0;
    }
    const metric = resolveMetric(b.typeIdentifier).id;
    await c.query(`INSERT INTO healthkit_checkpoints (device_connection_id, type_identifier, profile_id, anchor, backfill_complete, received_count, latest_sample_at, last_checked_at, last_success_at, pending_uploads, last_error)
      VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now(),$8,NULL)
      ON CONFLICT (device_connection_id, type_identifier) DO UPDATE SET anchor=EXCLUDED.anchor,
        backfill_complete = healthkit_checkpoints.backfill_complete OR EXCLUDED.backfill_complete,
        received_count = healthkit_checkpoints.received_count + EXCLUDED.received_count,
        latest_sample_at = GREATEST(healthkit_checkpoints.latest_sample_at, EXCLUDED.latest_sample_at),
        last_checked_at = now(), last_success_at = now(), pending_uploads = EXCLUDED.pending_uploads, last_error = NULL`,
      [deviceId, metric, profileId, b.anchor, !!b.backfillComplete, inserted, latest, b.pendingUploads ?? 0]);
    const summary = { inserted, duplicates, deleted, anchor: b.anchor, typeIdentifier: metric };
    await setSummary(c, cs.id, summary);
    if (!inserted && !deleted) await c.query(`UPDATE change_sets SET status='applied' WHERE id=$1`, [cs.id]);
    return { ...summary, replay: false };
  });
}

/** Device-side status that the server cannot observe itself (query ran, nothing new, authorization errors, queue size). */
export async function reportStatus(db: Db, access: Access, deviceId: string, types: { typeIdentifier: string; checkedAt?: string; pendingUploads?: number; error?: string | null }[]) {
  const d = await ownDevice(db, access, deviceId);
  for (const t of types) {
    const metric = resolveMetric(t.typeIdentifier).id;
    await db.query(`INSERT INTO healthkit_checkpoints (device_connection_id, type_identifier, profile_id, last_checked_at, pending_uploads, last_error)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (device_connection_id, type_identifier) DO UPDATE SET
      last_checked_at=COALESCE(EXCLUDED.last_checked_at, healthkit_checkpoints.last_checked_at), pending_uploads=EXCLUDED.pending_uploads, last_error=EXCLUDED.last_error`,
      [deviceId, metric, d.owner_profile_id, t.checkedAt ?? new Date().toISOString(), t.pendingUploads ?? 0, t.error ?? null]);
  }
}

export async function deviceStatus(db: Db, access: Access, profileId?: string) {
  const visible = permittedProfiles(access, 'measurements');
  const devices = await many(db, `SELECT id, owner_profile_id, device_name, simulated, created_at, revoked_at FROM device_connections
    WHERE household_id=$1 AND owner_profile_id = ANY($2) ${profileId ? 'AND owner_profile_id=$3' : ''} ORDER BY created_at`,
    profileId ? [access.actor.householdId, visible, profileId] : [access.actor.householdId, visible]);
  for (const d of devices) {
    const cps = await many(db, `SELECT type_identifier, anchor IS NOT NULL AS has_anchor, backfill_complete, received_count, latest_sample_at, last_checked_at, last_success_at, pending_uploads, last_error
      FROM healthkit_checkpoints WHERE device_connection_id=$1 ORDER BY type_identifier`, [d.id]);
    d.types = cps.map((cp) => ({
      typeIdentifier: cp.type_identifier, label: metricLabel(cp.type_identifier),
      lastChecked: cp.last_checked_at, latestMeasurement: cp.latest_sample_at, pendingUploads: cp.pending_uploads, error: cp.last_error,
      received: cp.received_count, backfillComplete: cp.backfill_complete,
      state: cp.last_error ? 'error' : cp.received_count > 0 ? 'ok' : 'No data received',
      verification: d.simulated ? 'simulated' : 'device',
    }));
  }
  return devices;
}

export async function addManual(db: Db, access: Access, input: { profileId: string; metric: string; value: number | null; unit?: string | null; valueText?: string | null; start: string; end?: string }) {
  assertCan(access, input.profileId, 'measurements', 'edit');
  const m = resolveMetric(input.metric);
  const end = input.end ?? input.start;
  const id = crypto.randomUUID();
  return one(db, `INSERT INTO measurements (household_id, profile_id, metric, kind, value, unit, value_text, start_at, end_at, source_name, origin, dedupe_key, content_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Manual entry','manual',$10,$11) RETURNING id`,
    [access.actor.householdId, input.profileId, m.id, m.kind, input.value, input.unit ?? ('unit' in m ? m.unit : null) ?? null, input.valueText ?? null, input.start, end,
      `manual:${id}`, contentKey(m.id, input.start, end, input.value, input.unit, 'Manual entry', input.valueText)]);
}

export interface SeriesQuery { profileId: string; metric?: string; unit?: string; source?: string; from?: string; to?: string; limit?: number }

export async function listMeasurements(db: Db, access: Access, q: SeriesQuery) {
  assertCan(access, q.profileId, 'measurements', 'view');
  const where = [`profile_id=$1`, `deleted_at IS NULL`];
  const p: unknown[] = [q.profileId];
  const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
  if (q.metric) add('metric=?', resolveMetric(q.metric).id);
  if (q.unit) add('unit=?', q.unit);
  if (q.source) add('source_name=?', q.source);
  if (q.from) add('start_at>=?', q.from);
  if (q.to) add('start_at<?', q.to);
  p.push(Math.min(q.limit ?? 2000, 10000));
  return many(db, `SELECT id, metric, kind, value, unit, value_text, payload, start_at, end_at, source_name, origin, external_id, device_connection_id
    FROM measurements WHERE ${where.join(' AND ')} ORDER BY start_at DESC LIMIT $${p.length}`, p);
}

/** Metrics available for a person, split by unit and source (overlapping sources are kept apart). */
export async function metricSummary(db: Db, access: Access, profileId: string) {
  assertCan(access, profileId, 'measurements', 'view');
  const rows = await many(db, `SELECT metric, unit, source_name, count(*)::int AS n, max(start_at) AS latest, min(start_at) AS earliest
    FROM measurements WHERE profile_id=$1 AND deleted_at IS NULL GROUP BY metric, unit, source_name ORDER BY metric, unit, source_name`, [profileId]);
  return rows.map((r) => ({ ...r, label: metricLabel(r.metric) }));
}

/** Daily trend (avg/min/max/sum) for one metric+unit, optionally one source. */
export async function trend(db: Db, access: Access, q: SeriesQuery & { metric: string }) {
  assertCan(access, q.profileId, 'measurements', 'view');
  const tz = (await one(db, `SELECT time_zone FROM profiles WHERE id=$1`, [q.profileId]))!.time_zone;
  const p: unknown[] = [q.profileId, resolveMetric(q.metric).id, tz];
  let extra = '';
  if (q.unit) { p.push(q.unit); extra += ` AND unit=$${p.length}`; }
  if (q.source) { p.push(q.source); extra += ` AND source_name=$${p.length}`; }
  if (q.from) { p.push(q.from); extra += ` AND start_at >= $${p.length}`; }
  if (q.to) { p.push(q.to); extra += ` AND start_at < $${p.length}`; }
  return many(db, `SELECT to_char(start_at AT TIME ZONE $3, 'YYYY-MM-DD') AS day, unit, count(*)::int AS n,
      avg(value) AS avg, min(value) AS min, max(value) AS max, sum(value) AS sum
    FROM measurements WHERE profile_id=$1 AND metric=$2 AND deleted_at IS NULL AND value IS NOT NULL ${extra}
    GROUP BY 1, unit ORDER BY 1`, p);
}

export { METRICS, can };
export type { PoolClient };
