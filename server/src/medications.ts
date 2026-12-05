// Medications: list, effective-dated schedules (revisions never rewrite the past), reminders on the calendar,
// refills, and a durable history. Prescriptions recorded at a visit only reach the list when a person confirms them.
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import type { Db } from './db';
import { many, one, tx } from './db';
import { Access, assertCan, can, permittedProfiles } from './authz';
import { badRequest, conflict, notFound } from './errors';
import { createEvent } from './calendar';
import { loadVisitForAccess } from './visits';

export interface ScheduleInput { effectiveFrom: string; dose: string; times: string[]; daysOfWeek?: number[] | null; reminders?: boolean; reason?: string | null }
export interface MedicationInput {
  profileId: string; name: string; strength?: string | null; form?: string | null; instructions?: string | null; prescriber?: string | null;
  pharmacy?: string | null; refillsRemaining?: number | null; supplyDays?: number | null; startedOn?: string | null; schedule?: ScheduleInput;
}

const BYDAY = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const untilFor = (date: string, tz: string) => DateTime.fromISO(date, { zone: tz }).endOf('day').toUTC().toFormat("yyyyLLdd'T'HHmmss'Z'");
const withUntil = (rrule: string, until: string) => rrule.split(';').filter((p) => !/^(UNTIL|COUNT)=/.test(p)).concat(`UNTIL=${until}`).join(';');

async function history(c: Db, medicationId: string, kind: string, detail: Record<string, unknown>, actor: string | null, visitItemId: string | null = null) {
  await c.query(`INSERT INTO medication_history (medication_id, kind, detail, visit_item_id, actor_profile) VALUES ($1,$2,$3,$4,$5)`,
    [medicationId, kind, JSON.stringify(detail), visitItemId, actor]);
}

async function loadMed(c: Db, access: Access, id: string, level: 'view' | 'edit') {
  const m = await one(c, `SELECT * FROM medications WHERE id=$1`, [id]);
  if (!m || m.household_id !== access.actor.householdId) throw notFound();
  assertCan(access, m.profile_id, 'medications', level);
  return m;
}

function validateSchedule(s: ScheduleInput) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.effectiveFrom)) throw badRequest('effectiveFrom must be YYYY-MM-DD');
  if (!s.times.length || s.times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw badRequest('times must be HH:mm');
  if (s.daysOfWeek && (!s.daysOfWeek.length || s.daysOfWeek.some((d) => d < 1 || d > 7))) throw badRequest('daysOfWeek must be 1-7');
}

/** One recurring "medication" reminder event per time of day, bounded by the revision's dates. Fixed, never replanned. */
async function createReminders(c: PoolClient, access: Access, med: any, s: ScheduleInput, effectiveTo: string | null) {
  const tz = (await one(c, `SELECT time_zone FROM profiles WHERE id=$1`, [med.profile_id]))!.time_zone;
  const ids: string[] = [];
  for (const t of s.times) {
    const [h, mi] = t.split(':').map(Number);
    let first = DateTime.fromISO(s.effectiveFrom, { zone: tz }).set({ hour: h, minute: mi });
    if (s.daysOfWeek?.length) while (!s.daysOfWeek.includes(first.weekday)) first = first.plus({ days: 1 });
    let rrule = s.daysOfWeek?.length ? `FREQ=WEEKLY;BYDAY=${[...s.daysOfWeek].sort().map((d) => BYDAY[d - 1]).join(',')}` : 'FREQ=DAILY';
    if (effectiveTo) rrule = withUntil(rrule, untilFor(effectiveTo, tz));
    const ev = await createEvent(c, access, { type: 'medication', title: `${med.name}${med.strength ? ' ' + med.strength : ''} — ${s.dose}`,
      start: first.toJSDate().toISOString(), end: first.plus({ minutes: 5 }).toJSDate().toISOString(), timeZone: tz,
      subjectProfileId: med.profile_id, rrule, flexibility: 'fixed', locked: true });
    ids.push(ev.eventId);
  }
  return ids;
}

/** Close a schedule revision on `lastDay`; its reminders stop after that day, earlier occurrences stay as they were. */
async function closeSchedule(c: PoolClient, med: any, sched: any, lastDay: string) {
  await c.query(`UPDATE medication_schedules SET effective_to=$2 WHERE id=$1`, [sched.id, lastDay]);
  const tz = (await one(c, `SELECT time_zone FROM profiles WHERE id=$1`, [med.profile_id]))!.time_zone;
  for (const eid of sched.reminder_event_ids ?? []) {
    const ev = await one(c, `SELECT rrule FROM events WHERE id=$1 FOR UPDATE`, [eid]);
    if (ev?.rrule) await c.query(`UPDATE events SET rrule=$2, version=version+1, updated_at=now() WHERE id=$1`, [eid, withUntil(ev.rrule, untilFor(lastDay, tz))]);
    // Exceptions (moved single reminders) after the last day are cancelled too.
    await c.query(`UPDATE events SET status='cancelled', version=version+1 WHERE series_id=$1 AND original_start > $2`, [eid, DateTime.fromISO(lastDay, { zone: tz }).endOf('day').toJSDate()]);
  }
}

async function insertSchedule(c: PoolClient, access: Access, med: any, s: ScheduleInput, visitItemId: string | null) {
  validateSchedule(s);
  const reminders = s.reminders ?? true;
  if (reminders) assertCan(access, med.profile_id, 'calendar', 'edit');
  const ids = reminders ? await createReminders(c, access, med, s, null) : [];
  return one(c, `INSERT INTO medication_schedules (medication_id, effective_from, dose, times, days_of_week, reminders, reminder_event_ids, reason, source_visit_item_id, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [med.id, s.effectiveFrom, s.dose, s.times, s.daysOfWeek ?? null, reminders, ids, s.reason ?? null, visitItemId, access.actor.profileId]);
}

export async function createMedicationTx(c: PoolClient, access: Access, input: MedicationInput, visitItemId: string | null = null) {
  if (!access.householdProfileIds.includes(input.profileId)) throw notFound();
  assertCan(access, input.profileId, 'medications', 'edit');
  if (!input.name?.trim()) throw badRequest('name is required');
  const med = await one(c, `INSERT INTO medications (household_id, profile_id, name, strength, form, instructions, prescriber, pharmacy, started_on, refills_remaining, supply_days, source_visit_item_id, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [access.actor.householdId, input.profileId, input.name.trim(), input.strength ?? null, input.form ?? null, input.instructions ?? null, input.prescriber ?? null,
      input.pharmacy ?? null, input.startedOn ?? input.schedule?.effectiveFrom ?? null, input.refillsRemaining ?? null, input.supplyDays ?? null, visitItemId, access.actor.profileId]);
  if (input.schedule) await insertSchedule(c, access, med, input.schedule, visitItemId);
  await history(c, med!.id, visitItemId ? 'prescription_applied' : 'started', { name: med!.name, strength: med!.strength, schedule: input.schedule ?? null }, access.actor.profileId, visitItemId);
  return med!;
}

export const createMedication = (access: Access, input: MedicationInput) => tx((c) => createMedicationTx(c, access, input));

/** New effective-dated revision. Must start after the current revision began; the current one ends the day before. */
export async function reviseScheduleTx(c: PoolClient, access: Access, medicationId: string, s: ScheduleInput, visitItemId: string | null = null) {
  const med = await loadMed(c, access, medicationId, 'edit');
  if (med.status !== 'active') throw badRequest('medication is stopped');
  await c.query(`SELECT 1 FROM medications WHERE id=$1 FOR UPDATE`, [medicationId]);
  validateSchedule(s);
  const current = await one(c, `SELECT * FROM medication_schedules WHERE medication_id=$1 AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1`, [medicationId]);
  if (current) {
    const from = DateTime.fromISO(current.effective_from);
    if (DateTime.fromISO(s.effectiveFrom) <= from) throw conflict(`a revision already takes effect on ${current.effective_from}; new changes must start after it`);
    await closeSchedule(c, med, current, DateTime.fromISO(s.effectiveFrom).minus({ days: 1 }).toISODate()!);
  }
  const row = await insertSchedule(c, access, med, s, visitItemId);
  await c.query(`UPDATE medications SET version=version+1, updated_at=now() WHERE id=$1`, [medicationId]);
  await history(c, medicationId, 'schedule_changed', { from: current ? { dose: current.dose, times: current.times, days: current.days_of_week } : null,
    to: { dose: s.dose, times: s.times, days: s.daysOfWeek ?? null }, effectiveFrom: s.effectiveFrom, reason: s.reason ?? null }, access.actor.profileId, visitItemId);
  return row;
}
export const reviseSchedule = (access: Access, id: string, s: ScheduleInput) => tx((c) => reviseScheduleTx(c, access, id, s));

export async function stopMedicationTx(c: PoolClient, access: Access, medicationId: string, stoppedOn: string, reason: string | null, visitItemId: string | null = null) {
  const med = await loadMed(c, access, medicationId, 'edit');
  if (med.status === 'stopped') return med;
  const current = await one(c, `SELECT * FROM medication_schedules WHERE medication_id=$1 AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1`, [medicationId]);
  if (current) {
    if (stoppedOn < current.effective_from) throw badRequest('stop date is before the current schedule started');
    await closeSchedule(c, med, current, stoppedOn);
  }
  await c.query(`UPDATE medications SET status='stopped', stopped_on=$2, version=version+1, updated_at=now() WHERE id=$1`, [medicationId, stoppedOn]);
  await history(c, medicationId, 'stopped', { stoppedOn, reason }, access.actor.profileId, visitItemId);
  return { ...med, status: 'stopped', stopped_on: stoppedOn };
}
export const stopMedication = (access: Access, id: string, on: string, reason: string | null) => tx((c) => stopMedicationTx(c, access, id, on, reason));

export async function recordRefill(access: Access, medicationId: string, input: { filledOn: string; refillsRemaining?: number | null; supplyDays?: number | null }) {
  return tx(async (c) => {
    const med = await loadMed(c, access, medicationId, 'edit');
    const supply = input.supplyDays ?? med.supply_days;
    const remaining = input.refillsRemaining !== undefined ? input.refillsRemaining : med.refills_remaining != null ? Math.max(0, med.refills_remaining - 1) : null;
    const due = supply ? DateTime.fromISO(input.filledOn).plus({ days: supply }).toISODate() : null;
    await c.query(`UPDATE medications SET last_filled_on=$2, refills_remaining=$3, supply_days=$4, next_refill_due=$5, version=version+1, updated_at=now() WHERE id=$1`,
      [medicationId, input.filledOn, remaining, supply, due]);
    await history(c, medicationId, 'refilled', { filledOn: input.filledOn, refillsRemaining: remaining, nextRefillDue: due }, access.actor.profileId);
    return { nextRefillDue: due, refillsRemaining: remaining };
  });
}

export async function getMedication(db: Db, access: Access, id: string) {
  const m = await loadMed(db, access, id, 'view');
  const [schedules, hist] = await Promise.all([
    many(db, `SELECT id, effective_from, effective_to, dose, times, days_of_week, reminders, reminder_event_ids, reason, source_visit_item_id, created_at
      FROM medication_schedules WHERE medication_id=$1 ORDER BY effective_from`, [id]),
    many(db, `SELECT h.kind, h.detail, h.visit_item_id, h.at, h.actor_profile, i.visit_id FROM medication_history h LEFT JOIN visit_items i ON i.id=h.visit_item_id
      WHERE h.medication_id=$1 ORDER BY h.at, h.id`, [id]),
  ]);
  const sourceVisit = m.source_visit_item_id ? await one(db, `SELECT visit_id FROM visit_items WHERE id=$1`, [m.source_visit_item_id]) : null;
  return { ...m, sourceVisitId: sourceVisit?.visit_id ?? null, schedules, history: hist };
}

/** Schedule in effect on a given local date. */
export function scheduleOn(schedules: any[], date: string) {
  return schedules.find((s) => s.effective_from <= date && (!s.effective_to || s.effective_to >= date)) ?? null;
}

export async function listMedications(db: Db, access: Access, profileId: string) {
  assertCan(access, profileId, 'medications', 'view');
  const meds = await many(db, `SELECT * FROM medications WHERE profile_id=$1 AND household_id=$2 ORDER BY status, name`, [profileId, access.actor.householdId]);
  const tz = (await one(db, `SELECT time_zone FROM profiles WHERE id=$1`, [profileId]))!.time_zone;
  const today = DateTime.now().setZone(tz).toISODate()!;
  const out = [];
  for (const m of meds) {
    const schedules = await many(db, `SELECT effective_from, effective_to, dose, times, days_of_week, reminders FROM medication_schedules WHERE medication_id=$1 ORDER BY effective_from`, [m.id]);
    out.push({ ...m, current: scheduleOn(schedules, today) ?? schedules.find((s) => s.effective_from > today) ?? null, schedules });
  }
  return out;
}

/** Refills due within `days` for every person the viewer may see medications for. */
export async function refillsDue(db: Db, access: Access, days = 7) {
  const allowed = permittedProfiles(access, 'medications');
  if (!allowed.length) return [];
  return many(db, `SELECT id, profile_id, name, strength, next_refill_due, refills_remaining FROM medications
    WHERE household_id=$1 AND profile_id = ANY($2) AND status='active' AND next_refill_due IS NOT NULL AND next_refill_due <= (current_date + $3::int)
    ORDER BY next_refill_due`, [access.actor.householdId, allowed, days]);
}

// ------------------------------------------------------------------------------------------------
// Prescription changes from a visit: proposed until a person confirms.
// ------------------------------------------------------------------------------------------------
export interface ApplyInput {
  action: 'start' | 'change' | 'stop'; medicationId?: string;
  name?: string; strength?: string | null; form?: string | null; instructions?: string | null; prescriber?: string | null;
  refillsRemaining?: number | null; supplyDays?: number | null; schedule?: ScheduleInput; stoppedOn?: string;
}

export async function applyPrescription(access: Access, itemId: string, input: ApplyInput) {
  return tx(async (c) => {
    const item = await one(c, `SELECT * FROM visit_items WHERE id=$1 FOR UPDATE`, [itemId]);
    if (!item) throw notFound();
    const visit = await loadVisitForAccess(c, access, item.visit_id, 'edit');
    assertCan(access, visit.subject_profile_id, 'medications', 'edit');
    if (item.kind !== 'prescription') throw badRequest('only prescription items can be applied');
    // Safe retry: applying twice returns the first result instead of duplicating the medication.
    if (item.status === 'applied') return { alreadyApplied: true, medicationId: item.data?.appliedMedicationId ?? null };
    if (item.status !== 'proposed') throw badRequest(`this prescription is ${item.status}`);
    let medicationId: string;
    if (input.action === 'start') {
      if (!input.name) throw badRequest('name is required');
      const med = await createMedicationTx(c, access, { profileId: visit.subject_profile_id, name: input.name, strength: input.strength, form: input.form,
        instructions: input.instructions ?? item.body, prescriber: input.prescriber ?? visit.provider, refillsRemaining: input.refillsRemaining,
        supplyDays: input.supplyDays, schedule: input.schedule }, item.id);
      medicationId = med.id;
    } else {
      if (!input.medicationId) throw badRequest('medicationId is required');
      const med = await loadMed(c, access, input.medicationId, 'edit');
      if (med.profile_id !== visit.subject_profile_id) throw badRequest('medication belongs to a different person');
      medicationId = med.id;
      if (input.action === 'change') {
        if (!input.schedule) throw badRequest('schedule is required');
        await reviseScheduleTx(c, access, med.id, { ...input.schedule, reason: input.schedule.reason ?? `Changed at visit${visit.provider ? ' with ' + visit.provider : ''}` }, item.id);
        if (input.instructions) await c.query(`UPDATE medications SET instructions=$2 WHERE id=$1`, [med.id, input.instructions]);
      } else {
        if (!input.stoppedOn) throw badRequest('stoppedOn is required');
        await stopMedicationTx(c, access, med.id, input.stoppedOn, `Stopped at visit${visit.provider ? ' with ' + visit.provider : ''}`, item.id);
      }
    }
    await c.query(`UPDATE visit_items SET status='applied', data = data || $2::jsonb WHERE id=$1`,
      [item.id, JSON.stringify({ appliedMedicationId: medicationId, appliedAction: input.action, appliedBy: access.actor.profileId, appliedAt: new Date().toISOString() })]);
    return { alreadyApplied: false, medicationId };
  });
}

