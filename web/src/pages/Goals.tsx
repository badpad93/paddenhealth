import React, { useEffect, useState } from 'react';
import { get, post, put } from '../api';
import { ErrorNote } from '../App';

const KINDS = ['endurance', 'strength', 'weight_loss', 'weight_gain', 'general_fitness', 'nutrition', 'custom'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function GoalsSection({ profileId, canEdit, onChange }: { profileId: string; canEdit: boolean; onChange?: () => void }) {
  const [goals, setGoals] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const empty = { kind: 'endurance', title: '', isPrimary: false, deadline: '', baselineValue: '', targetValue: '', metric: '', equipment: '', constraints: '',
    sessionsPerWeek: 3, sessionMinutes: 45, days: [2, 4, 6] as number[], from: '06:30', to: '20:00' };
  const [g, setG] = useState(empty);
  const load = () => get(`/api/profiles/${profileId}/goals`).then(setGoals, setErr);
  useEffect(() => { load(); }, [profileId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await post('/api/goals', {
        profileId, kind: g.kind, title: g.title, isPrimary: g.isPrimary, deadline: g.deadline || null,
        baseline: g.baselineValue ? { metric: g.metric || null, value: Number(g.baselineValue) } : null,
        target: g.targetValue ? { metric: g.metric || null, value: Number(g.targetValue) } : null,
        availability: g.days.map((d) => ({ weekday: d, start: g.from, end: g.to })),
        equipment: g.equipment.split(',').map((s) => s.trim()).filter(Boolean), constraints: g.constraints || null,
        preferences: { sessionsPerWeek: Number(g.sessionsPerWeek), sessionMinutes: Number(g.sessionMinutes) },
      });
      setG(empty); load(); onChange?.();
    } catch (er) { setErr(er); }
  }
  return (
    <section className="card">
      <h3>Goals</h3>
      <ErrorNote error={err} />
      <ul className="items">
        {goals.map((x) => (
          <li key={x.id}>
            <strong>{x.title}</strong> {x.is_primary && <span className="badge ok">primary</span>} <span className="muted small">{x.kind.replace('_', ' ')} · {x.status}{x.deadline ? ` · by ${x.deadline}` : ''}
              {x.baseline?.value !== undefined ? ` · from ${x.baseline.value}` : ''}{x.target?.value !== undefined ? ` to ${x.target.value}` : ''}
              {x.preferences?.sessionsPerWeek ? ` · ${x.preferences.sessionsPerWeek}×${x.preferences.sessionMinutes} min/week` : ''}</span>
            {canEdit && !x.is_primary && x.status === 'active' && <button className="link small" onClick={async () => { await put(`/api/goals/${x.id}`, { profileId, kind: x.kind, title: x.title, isPrimary: true, baseline: x.baseline, target: x.target, deadline: x.deadline, availability: x.availability, equipment: x.equipment, preferences: x.preferences, constraints: x.constraints }); load(); }}>Make primary</button>}
          </li>
        ))}
        {!goals.length && <li className="muted">No goals yet.</li>}
      </ul>
      {canEdit && (
        <form onSubmit={save} aria-label="New goal">
          <div className="grid2">
            <label>Goal<input value={g.title} onChange={(e) => setG({ ...g, title: e.target.value })} required placeholder="e.g. Run a 10k" /></label>
            <label>Kind<select value={g.kind} onChange={(e) => setG({ ...g, kind: e.target.value })}>{KINDS.map((k) => <option key={k} value={k}>{k.replace('_', ' ')}</option>)}</select></label>
            <label>Measure (optional)<input value={g.metric} onChange={(e) => setG({ ...g, metric: e.target.value })} placeholder="e.g. weight" /></label>
            <label>Deadline<input type="date" value={g.deadline} onChange={(e) => setG({ ...g, deadline: e.target.value })} /></label>
            <label>Baseline<input value={g.baselineValue} onChange={(e) => setG({ ...g, baselineValue: e.target.value })} /></label>
            <label>Target<input value={g.targetValue} onChange={(e) => setG({ ...g, targetValue: e.target.value })} /></label>
            <label>Sessions per week<input value={g.sessionsPerWeek} onChange={(e) => setG({ ...g, sessionsPerWeek: e.target.value as any })} /></label>
            <label>Minutes per session<input value={g.sessionMinutes} onChange={(e) => setG({ ...g, sessionMinutes: e.target.value as any })} /></label>
            <label>Available from<input type="time" value={g.from} onChange={(e) => setG({ ...g, from: e.target.value })} /></label>
            <label>Available until<input type="time" value={g.to} onChange={(e) => setG({ ...g, to: e.target.value })} /></label>
            <label>Equipment (comma separated)<input value={g.equipment} onChange={(e) => setG({ ...g, equipment: e.target.value })} /></label>
            <label>Constraints (e.g. knee injury)<input value={g.constraints} onChange={(e) => setG({ ...g, constraints: e.target.value })} /></label>
          </div>
          <fieldset><legend>Days available</legend>{DAYS.map((d, i) => (
            <label key={d} className="chip"><input type="checkbox" checked={g.days.includes(i + 1)} onChange={() => setG({ ...g, days: g.days.includes(i + 1) ? g.days.filter((x) => x !== i + 1) : [...g.days, i + 1] })} />{d}</label>))}</fieldset>
          <label className="chip"><input type="checkbox" checked={g.isPrimary} onChange={(e) => setG({ ...g, isPrimary: e.target.checked })} />Primary goal</label>
          <button className="primary" type="submit">Add goal</button>
        </form>
      )}
    </section>
  );
}
