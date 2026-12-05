import React, { useEffect, useState } from 'react';
import { get, post } from '../api';
import { ErrorNote, useApp } from '../App';

const fmt = (s: string) => new Date(s).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const mondayOf = (d = new Date()) => { const x = new Date(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x.toISOString().slice(0, 10); };

/** Planner conflicts that need a person's decision; shown on the calendar regardless of filters. */
export function PlannerDecisions({ onChange }: { onChange?: () => void }) {
  const { nameOf } = useApp();
  const [items, setItems] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const load = () => get<any[]>('/api/planner/conflicts').then(setItems, setErr);
  useEffect(() => { load(); }, []);
  if (!items.length && !err) return null;
  return (
    <section className="warn" aria-label="Planner needs a decision">
      <ErrorNote error={err} />
      <strong>The planner couldn't fit {items.length} item{items.length > 1 ? 's' : ''}</strong>
      <ul className="small">
        {items.map((c) => (
          <li key={c.id}>{nameOf(c.profile_id)}: <strong>{c.title}</strong> — {c.reason}
            <div>{c.choices.map((ch: any) => (
              <button key={ch.id} className="small" onClick={async () => { try { await post(`/api/planner/conflicts/${c.id}/resolve`, { choice: ch.id }); load(); onChange?.(); } catch (e) { setErr(e); } }}>{ch.label}</button>
            ))}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Per-person planner: generate a week, replan now, see every revision with its trigger and reason, undo in one tap. */
export function PlannerPanel({ profileId, canEdit }: { profileId: string; canEdit: boolean }) {
  const [changes, setChanges] = useState<any[]>([]);
  const [week, setWeek] = useState(mondayOf());
  const [meals, setMeals] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const load = () => get<any[]>(`/api/planner/changes?profileId=${profileId}`).then(setChanges, setErr);
  useEffect(() => { load(); }, [profileId]);
  const run = async (f: () => Promise<string>) => { try { setMsg(await f()); setErr(null); load(); } catch (e) { setErr(e); } };
  return (
    <section className="card" aria-label="Planner">
      <h3>Plan</h3>
      <ErrorNote error={err} />
      {canEdit && (
        <div className="row">
          <label>Week of<input type="date" value={week} onChange={(e) => setWeek(e.target.value)} /></label>
          <label className="chip"><input type="checkbox" checked={meals} onChange={(e) => setMeals(e.target.checked)} />Include meals</label>
          <button className="primary" onClick={() => run(async () => {
            const r = await post<any>('/api/planner/generate', { profileId, weekStart: week, meals });
            return `Planned ${r.workouts} session(s)${r.meals ? ` and ${r.meals} meal(s)` : ''}${r.unplaced.length ? `; couldn't fit: ${r.unplaced.join(', ')}` : ''}.`;
          })}>Generate week</button>
          <button onClick={() => run(async () => {
            const r = await post<any>('/api/planner/replan', { profileId });
            return r.moved.length || r.conflicts.length ? `Moved ${r.moved.length}; ${r.conflicts.length} need a decision.` : 'Nothing needed to change.';
          })}>Replan now</button>
        </div>
      )}
      {msg && <p className="muted" role="status">{msg}</p>}
      <h4>Plan changes</h4>
      <ul className="items">
        {changes.map((c) => (
          <li key={c.id}>
            <strong>{c.reason}</strong> <span className="muted small">{c.trigger} · {fmt(c.created_at)} · {c.status.replace('_', ' ')}</span>
            {canEdit && c.status === 'applied' && <button className="small" onClick={() => run(async () => {
              const r = await post<any>(`/api/planner/changes/${c.id}/undo`, {});
              return r.conflicts?.length ? `Undone except ${r.conflicts.length} item(s) you edited since — your edits were kept.` : 'Undone. Those items stay where they are on future replans.';
            })}>Undo</button>}
            <ul className="small">
              {c.records.map((r: any, i: number) => (
                <li key={i}>{r.op === 'insert' ? `Added ${r.after?.title} at ${fmt(r.after?.start_at)}`
                  : `${r.after?.title ?? r.before?.title}: ${fmt(r.before?.start_at)} → ${fmt(r.after?.start_at)}${r.after?.why ? ` (${r.after.why})` : ''}`}</li>
              ))}
            </ul>
          </li>
        ))}
        {!changes.length && <li className="muted">No planner changes yet.</li>}
      </ul>
    </section>
  );
}
