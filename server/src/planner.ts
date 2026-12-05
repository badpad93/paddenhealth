// Adaptive planner: generates dated workouts, recovery and meals that fit the person's FULL calendar, and replans
// future flexible items when meaningful changes occur. Every revision is recorded (trigger, old plan, new plan,
// reason) and can be undone; undone items become manual overrides that later replans and syncs respect.
import { DateTime } from 'luxon';
import type { PoolClient } from 'pg';
import { getPool, many, one, tx } from './db';
import { Access, assertCan, can } from './authz';
import { badRequest, notFound } from './errors';
import { expand, rawEventsFor, createEvent, getEventRow } from './calendar';
import { openChangeSet, record, undoChangeSet } from './history';
import { allergyWarnings, createMealPlan } from './food';

interface Window { start: string; end: string }
const DEFAULT_WINDOW: Window = { start: '06:00', end: '21:00' };
const STEP_MIN = 15;

async function primaryGoal(db: PoolClient | ReturnType<typeof getPool>, profileId: string) {
  return one(db, `SELECT * FROM goals WHERE profile_id=$1 AND status='active' ORDER BY is_primary DESC, created_at LIMIT 1`, [profileId]);
}

function windowsFor(goal: any, weekday: number): Window[] {
  const av = (goal?.availability ?? []) as { weekday: number; start: string; end: string }[];
  if (!av.length) return [DEFAULT_WINDOW];
  return av.filter((a) => a.weekday === weekday).map((a) => ({ start: a.start, end: a.end }));
}

interface Busy { start: number; end: number; eventId: string; title: string }

/** Busy intervals for everyone affected, from ALL their events (view filters never apply here). */
async function busyFor(db: any, householdId: string, profileIds: string[], from: Date, to: Date, excludeEventIds: string[] = []): Promise<Busy[]> {
  const rows = await rawEventsFor(db, householdId, profileIds, from, to);
  return (await expand(db, rows, from, to))
    .filter((x) => x.row.status !== 'cancelled' && !x.row.all_day && !excludeEventIds.includes(x.row.id) && !(x.row.series_id && excludeEventIds.includes(x.row.series_id)))
    .map((x) => ({ start: +x.start, end: +x.end, eventId: x.row.id, title: x.row.title }));
}
const overlaps = (s: number, e: number, busy: Busy[]) => busy.filter((b) => b.start < e && s < b.end);

/**
 * Find a slot of `durationMs` for these people on the given local dates, inside availability windows,
 * closest to `preferred`, not in the past, free for every participant.
 */
async function findSlot(db: any, householdId: string, profileIds: string[], goal: any, tz: string, dates: string[], durationMs: number, preferred: DateTime, exclude: string[], now = Date.now()) {
  if (!dates.length) return null;
  const from = DateTime.fromISO(dates[0], { zone: tz }).startOf('day').toJSDate();
  const to = DateTime.fromISO(dates[dates.length - 1], { zone: tz }).endOf('day').toJSDate();
  const busy = await busyFor(db, householdId, profileIds, from, to, exclude);
  const candidates: number[] = [];
  for (const d of dates) {
    const day = DateTime.fromISO(d, { zone: tz });
    for (const w of windowsFor(goal, day.weekday)) {
      const [sh, sm] = w.start.split(':').map(Number), [eh, em] = w.end.split(':').map(Number);
      let t = day.set({ hour: sh, minute: sm, second: 0, millisecond: 0 });
      const end = day.set({ hour: eh, minute: em, second: 0, millisecond: 0 });
      while (+t + durationMs <= +end) { candidates.push(+t); t = t.plus({ minutes: STEP_MIN }); }
    }
  }
  candidates.sort((a, b) => Math.abs(a - +preferred) - Math.abs(b - +preferred) || a - b);
  for (const c of candidates) {
    if (c < now) continue;
    if (!overlaps(c, c + durationMs, busy).length) return { start: new Date(c), end: new Date(c + durationMs) };
  }
  return null;
}

const datesBetween = (a: string, b: string) => {
  const out: string[] = [];
  for (let d = DateTime.fromISO(a); d <= DateTime.fromISO(b); d = d.plus({ days: 1 })) out.push(d.toISODate()!);
  return out;
};

const snap = (e: any) => ({ title: e.title, start_at: e.start_at, end_at: e.end_at, status: e.status, flex_start: e.flex_start, flex_end: e.flex_end, manual_override: e.manual_override, version: e.version });

// ------------------------------------------------------------------------------------------------
// Generation
// ------------------------------------------------------------------------------------------------
function sessionTitle(goal: any) {
  const eq = (goal.equipment ?? []).map((x: string) => x.toLowerCase());
  switch (goal.kind) {
    case 'endurance': return 'Run';
    case 'strength': return eq.some((x: string) => x.includes('dumbbell') || x.includes('barbell')) ? 'Weights strength session' : 'Bodyweight strength';
    case 'weight_loss': return 'Brisk walk + circuit';
    default: return 'Workout';
  }
}

export async function generateWeek(access: Access, profileId: string, weekStart: string, opts: { meals?: boolean } = {}) {
  assertCan(access, profileId, 'fitness', 'edit');
  if (opts.meals) assertCan(access, profileId, 'nutrition', 'edit');
  return tx(async (c) => {
    const p = await one(c, `SELECT time_zone, display_name FROM profiles WHERE id=$1`, [profileId]);
    const tz = p!.time_zone;
    const goal = await primaryGoal(c, profileId);
    if (!goal) throw badRequest('Add a goal first; the planner works from the primary goal');
    const monday = DateTime.fromISO(weekStart, { zone: tz }).startOf('week');
    const days = Array.from({ length: 7 }, (_, i) => monday.plus({ days: i }));
    const existing = await one(c, `SELECT count(*)::int AS n FROM events e JOIN event_participants ep ON ep.event_id=e.id WHERE ep.profile_id=$1 AND e.source='planner'
      AND e.status='confirmed' AND e.start_at >= $2 AND e.start_at < $3`, [profileId, monday.toJSDate(), monday.plus({ days: 7 }).toJSDate()]);
    if (existing!.n > 0) throw badRequest('This week already has a plan; edit it or let replanning adjust it');
    const cs = await openChangeSet(c, { householdId: access.actor.householdId, kind: 'planner', trigger: 'generate', reason: `Weekly plan for “${goal.title}”`, createdBy: access.actor.profileId });
    const n = Math.max(1, Math.min(7, Number(goal.preferences?.sessionsPerWeek ?? 3)));
    const minutes = Math.max(10, Number(goal.preferences?.sessionMinutes ?? 45));
    const flexWindow = (goal.preferences?.flexWindow as 'same_day' | 'week') ?? 'same_day';
    const availableDays = days.filter((d) => windowsFor(goal, d.weekday).length);
    // Spread sessions evenly over available days, leaving recovery gaps where possible.
    const chosen: DateTime[] = [];
    for (let i = 0; i < n && availableDays.length; i++) chosen.push(availableDays[Math.floor((i * availableDays.length) / n)]);
    const created: string[] = []; const unplaced: string[] = [];
    const title = sessionTitle(goal);
    const notes = goal.constraints ? `Planner note — respect: ${goal.constraints}` : null;
    const place = async (day: DateTime, label: string, mins: number) => {
      const pref = day.set({ hour: Number(windowsFor(goal, day.weekday)[0].start.split(':')[0]), minute: Number(windowsFor(goal, day.weekday)[0].start.split(':')[1]) });
      const slot = await findSlot(c, access.actor.householdId, [profileId], goal, tz, [day.toISODate()!], mins * 60000, pref, []);
      if (!slot) {
        unplaced.push(label);
        await c.query(`INSERT INTO planner_conflicts (household_id, profile_id, plan_date, title, reason, trigger, choices) VALUES ($1,$2,$3,$4,$5,'generate',$6)`,
          [access.actor.householdId, profileId, day.toISODate(), label, `No free ${mins}-minute slot on ${day.toFormat('cccc d LLL')} within your available hours`,
            JSON.stringify([{ id: 'skip', label: 'Skip this session', action: 'skip' }])]);
        return;
      }
      const ev = await createEvent(c, access, { type: 'workout', title: label, start: slot.start.toISOString(), end: slot.end.toISOString(), participantIds: [profileId],
        source: 'planner', flexibility: 'flexible', flexWindow, notes });
      const row = await getEventRow(c, ev.eventId);
      await record(c, cs.id, 'events', ev.eventId, 'insert', null, snap(row), row!.version);
      created.push(ev.eventId);
    };
    for (const d of chosen) await place(d, `${title} (${minutes} min)`, minutes);
    const restDay = availableDays.find((d) => !chosen.some((c2) => +c2 === +d));
    if (restDay) await place(restDay, 'Recovery — mobility & easy walk (20 min)', 20);

    const meals: string[] = []; const skippedMeals: string[] = [];
    if (opts.meals) {
      const recipes = await many(c, `SELECT r.id, r.name, array_agg(ri.food_id) AS foods FROM recipes r JOIN recipe_ingredients ri ON ri.recipe_id=r.id WHERE r.household_id=$1 GROUP BY r.id ORDER BY r.name`, [access.actor.householdId]);
      const safe = [];
      for (const r of recipes) if (!(await allergyWarnings(c, [profileId], r.foods)).length) safe.push(r);
      const dinner = String(goal.preferences?.dinnerTime ?? '18:30').split(':').map(Number);
      for (const [i, d] of days.entries()) {
        if (!safe.length) break;
        const s = d.set({ hour: dinner[0], minute: dinner[1] });
        // Keep existing (e.g. manually locked) meals: don't plan over a day that already has one.
        const has = await one(c, `SELECT 1 FROM events e JOIN event_participants ep ON ep.event_id=e.id WHERE ep.profile_id=$1 AND e.type='meal' AND e.status='confirmed'
          AND e.start_at >= $2 AND e.start_at < $3`, [profileId, d.startOf('day').toJSDate(), d.endOf('day').toJSDate()]);
        if (has) { skippedMeals.push(d.toISODate()!); continue; }
        const r = safe[i % safe.length];
        const plan = await createMealPlan(c, access, { recipeId: r.id, start: s.toJSDate().toISOString(), end: s.plus({ minutes: 45 }).toJSDate().toISOString(),
          people: [{ profileId }], source: 'planner', flexibility: 'flexible' });
        const row = await getEventRow(c, plan.eventId);
        await record(c, cs.id, 'events', plan.eventId, 'insert', null, snap(row), row!.version);
        meals.push(plan.eventId);
      }
      if (safe.length) {
        const sunday = days[6].set({ hour: 15, minute: 0 });
        const prep = await createEvent(c, access, { type: 'meal', title: 'Meal prep', start: sunday.toJSDate().toISOString(), end: sunday.plus({ minutes: 90 }).toJSDate().toISOString(),
          participantIds: [profileId], source: 'planner', flexibility: 'flexible', flexWindow: 'week' });
        const row = await getEventRow(c, prep.eventId);
        await record(c, cs.id, 'events', prep.eventId, 'insert', null, snap(row), row!.version);
      }
    }
    return { changeSetId: cs.id, workouts: created.length, unplaced, meals: meals.length, skippedMealDays: skippedMeals };
  });
}

// ------------------------------------------------------------------------------------------------
// Replanning
// ------------------------------------------------------------------------------------------------
export interface ReplanResult { changeSetId: string | null; moved: { eventId: string; title: string; from: string; to: string }[]; conflicts: { eventId: string; title: string; reason: string }[] }

/**
 * Move future flexible planner items that now collide with something. Only planner-created, flexible, unlocked,
 * not completed, not manually overridden items move; fixed events, history, locked meals, clinician items and
 * medication schedules are never touched. No collisions -> no change at all.
 */
export async function replan(householdId: string, profileIds: string[], trigger: string, reason: string, actorProfileId: string | null = null, now = Date.now()): Promise<ReplanResult> {
  const result: ReplanResult = { changeSetId: null, moved: [], conflicts: [] };
  if (!profileIds.length) return result;
  return tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`replan:${householdId}`]);
    const items = await many(c, `SELECT DISTINCT e.* FROM events e JOIN event_participants ep ON ep.event_id=e.id
      WHERE e.household_id=$1 AND ep.profile_id = ANY($2) AND e.source='planner' AND e.flexibility='flexible' AND NOT e.locked AND NOT e.manual_override
        AND e.completed_at IS NULL AND e.status='confirmed' AND e.rrule IS NULL AND e.start_at > to_timestamp($3 / 1000.0) ORDER BY e.start_at`, [householdId, profileIds, now]);
    let csId: string | null = null;
    for (const ev of items) {
      const participants = (await many(c, `SELECT profile_id FROM event_participants WHERE event_id=$1`, [ev.id])).map((r) => r.profile_id);
      const busy = await busyFor(c, householdId, participants, ev.start_at, ev.end_at, [ev.id]);
      const clashes = overlaps(+ev.start_at, +ev.end_at, busy);
      if (!clashes.length) {
        await c.query(`UPDATE planner_conflicts SET status='resolved', resolution='no longer conflicting', resolved_at=now() WHERE event_id=$1 AND status='open'`, [ev.id]);
        continue;
      }
      const goal = await primaryGoal(c, participants[0]);
      const tz = (await one(c, `SELECT time_zone FROM profiles WHERE id=$1`, [participants[0]]))!.time_zone;
      const dates = datesBetween(ev.flex_start, ev.flex_end);
      const dur = +ev.end_at - +ev.start_at; // duration is preserved
      const slot = await findSlot(c, householdId, participants, goal, tz, dates, dur, DateTime.fromJSDate(ev.start_at, { zone: tz }), [ev.id], now);
      const why = `${clashes[0].title} now overlaps`;
      if (slot) {
        if (!csId) csId = (await openChangeSet(c, { householdId, kind: 'planner', trigger, reason, createdBy: actorProfileId })).id;
        const before = snap(ev);
        const after = await one(c, `UPDATE events SET start_at=$2, end_at=$3, version=version+1, updated_at=now() WHERE id=$1 RETURNING *`, [ev.id, slot.start, slot.end]);
        await record(c, csId, 'events', ev.id, 'update', before, { ...snap(after), why }, after!.version);
        await c.query(`UPDATE planner_conflicts SET status='resolved', resolution='moved by planner', resolved_at=now() WHERE event_id=$1 AND status='open'`, [ev.id]);
        result.moved.push({ eventId: ev.id, title: ev.title, from: ev.start_at.toISOString(), to: slot.start.toISOString() });
      } else {
        // No valid slot: flag it and offer choices instead of silently breaking the window.
        const choices: any[] = [{ id: 'skip', label: 'Skip this session', action: 'skip' }, { id: 'keep', label: 'Keep it where it is (overlap)', action: 'keep' }];
        const minutes = Math.round(dur / 60000);
        if (minutes >= 30) {
          const shorter = await findSlot(c, householdId, participants, goal, tz, dates, Math.round(dur / 2), DateTime.fromJSDate(ev.start_at, { zone: tz }), [ev.id], now);
          if (shorter) choices.push({ id: 'shorten', label: `Shorten to ${Math.round(minutes / 2)} min at ${DateTime.fromJSDate(shorter.start, { zone: tz }).toFormat('ccc h:mm a')} (a lighter session instead of ${minutes} min)`, action: 'move', start: shorter.start, end: shorter.end });
        }
        const outside = await findSlot(c, householdId, participants, goal, tz, datesBetween(DateTime.fromISO(ev.flex_end).plus({ days: 1 }).toISODate()!, DateTime.fromISO(ev.flex_end).plus({ days: 3 }).toISODate()!), dur, DateTime.fromJSDate(ev.start_at, { zone: tz }), [ev.id], now);
        if (outside) choices.push({ id: 'outside', label: `Move outside its window to ${DateTime.fromJSDate(outside.start, { zone: tz }).toFormat('ccc d LLL h:mm a')}`, action: 'move', start: outside.start, end: outside.end });
        await c.query(`INSERT INTO planner_conflicts (household_id, profile_id, event_id, plan_date, title, reason, trigger, choices) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT (event_id) WHERE status='open' AND event_id IS NOT NULL DO UPDATE SET reason=EXCLUDED.reason, choices=EXCLUDED.choices, trigger=EXCLUDED.trigger`,
          [householdId, participants[0], ev.id, ev.flex_start, ev.title, `${why} and there is no free slot within its ${ev.flex_window?.replace('_', ' ')} window`, trigger, JSON.stringify(choices)]);
        result.conflicts.push({ eventId: ev.id, title: ev.title, reason: why });
      }
    }
    result.changeSetId = csId;
    return result;
  });
}

/** Called after any schedule change (manual edit, sync, import): replans everyone who shares the changed events. */
export async function afterScheduleChange(householdId: string, eventIds: string[], trigger: string, reason: string, actorProfileId: string | null = null) {
  if (!eventIds.length) return null;
  const people = (await many(getPool(), `SELECT DISTINCT profile_id FROM event_participants WHERE event_id = ANY($1)
      UNION SELECT DISTINCT ep.profile_id FROM event_participants ep JOIN events e ON e.id=ep.event_id WHERE e.series_id = ANY($1)`, [eventIds])).map((r) => r.profile_id);
  return replan(householdId, people, trigger, reason, actorProfileId);
}

export async function undoPlannerChange(access: Access, changeSetId: string) {
  const cs = await one(getPool(), `SELECT * FROM change_sets WHERE id=$1 AND household_id=$2 AND kind='planner'`, [changeSetId, access.actor.householdId]);
  if (!cs) throw notFound();
  const subjects = await many(getPool(), `SELECT DISTINCT ep.profile_id FROM change_records r JOIN event_participants ep ON ep.event_id=r.entity_id WHERE r.change_set_id=$1`, [changeSetId]);
  for (const s of subjects) assertCan(access, s.profile_id, 'fitness', 'edit');
  return tx(async (c) => undoChangeSet(c, changeSetId, access.actor.profileId, {
    // Restored items become manual overrides so the next replan/sync leaves them where the person put them.
    onEventRestored: async (id) => {
      await c.query(`UPDATE events SET manual_override=true WHERE id=$1 AND source='planner'`, [id]);
      await c.query(`UPDATE planner_conflicts SET status='resolved', resolution='undone; kept where you put it', resolved_at=now() WHERE event_id=$1 AND status='open'`, [id]);
    },
  }));
}

export async function plannerChanges(access: Access, profileId?: string) {
  const sets = await many(getPool(), `SELECT cs.id, cs.trigger, cs.reason, cs.status, cs.created_at, cs.undo_conflicts FROM change_sets cs WHERE cs.household_id=$1 AND cs.kind='planner' ORDER BY created_at DESC LIMIT 30`, [access.actor.householdId]);
  const out = [];
  for (const s of sets) {
    const recs = await many(getPool(), `SELECT r.entity_id, r.op, r.before, r.after FROM change_records r WHERE r.change_set_id=$1 ORDER BY r.id`, [s.id]);
    const visible = [];
    for (const r of recs) {
      const ps = (await many(getPool(), `SELECT profile_id FROM event_participants WHERE event_id=$1`, [r.entity_id])).map((x) => x.profile_id);
      if (ps.some((p) => can(access, p, 'fitness', 'view') || can(access, p, 'nutrition', 'view')) && (!profileId || ps.includes(profileId))) visible.push(r);
    }
    if (visible.length) out.push({ ...s, records: visible });
  }
  return out;
}

export async function listPlannerConflicts(access: Access) {
  const rows = await many(getPool(), `SELECT * FROM planner_conflicts WHERE household_id=$1 AND status='open' ORDER BY created_at`, [access.actor.householdId]);
  return rows.filter((r) => can(access, r.profile_id, 'fitness', 'view'));
}

export async function resolvePlannerConflict(access: Access, id: string, choiceId: string) {
  return tx(async (c) => {
    const pc = await one(c, `SELECT * FROM planner_conflicts WHERE id=$1 AND household_id=$2 AND status='open' FOR UPDATE`, [id, access.actor.householdId]);
    if (!pc) throw notFound();
    assertCan(access, pc.profile_id, 'fitness', 'edit');
    const choice = (pc.choices as any[]).find((x) => x.id === choiceId);
    if (!choice) throw badRequest('unknown choice');
    if (pc.event_id) {
      const cs = await openChangeSet(c, { householdId: pc.household_id, kind: 'planner', trigger: 'conflict-choice', reason: `${pc.title}: ${choice.label}`, createdBy: access.actor.profileId });
      const before = await one(c, `SELECT * FROM events WHERE id=$1 FOR UPDATE`, [pc.event_id]);
      let after;
      if (choice.action === 'skip') after = await one(c, `UPDATE events SET status='cancelled', version=version+1 WHERE id=$1 RETURNING *`, [pc.event_id]);
      else if (choice.action === 'move') after = await one(c, `UPDATE events SET start_at=$2, end_at=$3, manual_override=true, version=version+1 WHERE id=$1 RETURNING *`, [pc.event_id, choice.start, choice.end]);
      else after = await one(c, `UPDATE events SET manual_override=true, version=version+1 WHERE id=$1 RETURNING *`, [pc.event_id]);
      await record(c, cs.id, 'events', pc.event_id, 'update', snap(before), snap(after), after!.version);
    }
    await c.query(`UPDATE planner_conflicts SET status='resolved', resolution=$2, resolved_at=now() WHERE id=$1`, [id, choiceId]);
    return { ok: true };
  });
}
