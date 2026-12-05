// Scheduling conflicts (overlaps) per person, computed over ALL of a person's events regardless of the
// viewer's current Person/Type filters, so a workouts-only view still learns that a moved shift collides.
import type { Db } from './db';
import { Access, can, permittedProfiles } from './authz';
import { expand, rawEventsFor, Expanded } from './calendar';

export interface ScheduleConflict {
  profileId: string;
  a: { id: string; title: string; type: string; start: string; end: string; flexibility: string };
  b: { id: string; title: string; type: string; start: string; end: string; flexibility: string } | { busy: true; start: string; end: string };
}

const occId = (x: Expanded) => (x.masterId ? `${x.masterId}:${x.start.toISOString()}` : x.row.id);

export async function overlapsFor(db: Db, householdId: string, profileId: string, from: Date, to: Date) {
  const rows = await rawEventsFor(db, householdId, [profileId], from, to);
  const occ = (await expand(db, rows, from, to)).filter((x) => x.row.status !== 'cancelled' && !x.row.all_day && !x.row.completed_at && +x.end > +x.start);
  const pairs: [Expanded, Expanded][] = [];
  for (let i = 0; i < occ.length; i++) {
    for (let j = i + 1; j < occ.length && occ[j].start < occ[i].end; j++) {
      if (occ[j].start < occ[i].end && occ[i].start < occ[j].end && occId(occ[i]) !== occId(occ[j])) pairs.push([occ[i], occ[j]]);
    }
  }
  return pairs;
}

export async function scheduleConflicts(db: Db, access: Access, from: Date, to: Date): Promise<ScheduleConflict[]> {
  const out: ScheduleConflict[] = [];
  for (const pid of permittedProfiles(access, 'calendar')) {
    for (const [x, y] of await overlapsFor(db, access.actor.householdId, pid, from, to)) {
      const view = (e: Expanded) => {
        const visible = (e.row.participants ?? []).some((p) => can(access, p.profile_id, 'calendar', 'view'));
        if (!visible) return { busy: true as const, start: e.start.toISOString(), end: e.end.toISOString() };
        const title = e.row.type === 'medication' && e.row.subject_profile_id && !can(access, e.row.subject_profile_id, 'medications') ? 'Medication reminder' : e.row.title;
        return { id: occId(e), title, type: e.row.type, start: e.start.toISOString(), end: e.end.toISOString(), flexibility: e.row.flexibility };
      };
      const a = view(x), b = view(y);
      // Put a visible event first.
      if ('busy' in a && !('busy' in b)) out.push({ profileId: pid, a: b as any, b: a }); else if (!('busy' in a)) out.push({ profileId: pid, a, b });
    }
  }
  return out;
}
