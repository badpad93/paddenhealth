import { PlannerDecisions } from './Planner';
import React, { useEffect, useMemo, useState } from 'react';
import { del, EVENT_TYPES, get, Occurrence, post, TYPE_LABEL } from '../api';
import { ErrorNote, navigate, useApp } from '../App';
import { EventForm } from './EventForm';

const startOfWeek = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const fmtDate = (iso: string) => new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });

interface SavedView { id: string; name: string; person_ids: string[]; types: string[] }

export function CalendarPage() {
  const { profiles, nameOf } = useApp();
  const [weekStart, setWeekStart] = useState(() => {
    const p = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('week');
    return startOfWeek(p ? new Date(p + 'T12:00:00') : new Date());
  });
  const [persons, setPersons] = useState<string[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [events, setEvents] = useState<Occurrence[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [creating, setCreating] = useState(false);
  const [conflicts, setConflicts] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const load = async () => {
    const qs = new URLSearchParams({ from: weekStart.toISOString(), to: addDays(weekStart, 7).toISOString() });
    if (persons.length) qs.set('person', persons.join(','));
    if (types.length) qs.set('type', types.join(','));
    try {
      setEvents(await get(`/api/events?${qs}`));
      // Conflicts are computed over everyone's full calendar, independent of the current filters.
      setConflicts(await get(`/api/conflicts?from=${encodeURIComponent(weekStart.toISOString())}&to=${encodeURIComponent(addDays(weekStart, 7).toISOString())}`));
      setErr(null);
    } catch (e) { setErr(e); }
  };
  useEffect(() => { load(); }, [weekStart, persons.join(), types.join()]);
  useEffect(() => { get<SavedView[]>('/api/views').then(setViews); }, []);

  const permitted = profiles.filter((p) => p.access.calendar);
  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  async function saveView() {
    const name = prompt('Name this view');
    if (!name) return;
    await post('/api/views', { name, personIds: persons, types });
    setViews(await get('/api/views'));
  }

  return (
    <div>
      <header className="page-head">
        <h1>Calendar</h1>
        <div className="row">
          <button onClick={() => setWeekStart(addDays(weekStart, -7))} aria-label="Previous week">←</button>
          <button onClick={() => setWeekStart(startOfWeek(new Date()))}>This week</button>
          <button onClick={() => setWeekStart(addDays(weekStart, 7))} aria-label="Next week">→</button>
          <span className="muted">{weekStart.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}</span>
          <button className="primary" onClick={() => setCreating(true)}>New event</button>
        </div>
      </header>

      <section className="filters card">
        <div className="filter-group" aria-label="Person filter">
          <span className="filter-label">Person</span>
          {permitted.map((p) => (
            <label key={p.id} className={`chip ${persons.includes(p.id) ? 'on' : ''}`}>
              <input type="checkbox" checked={persons.includes(p.id)} onChange={() => toggle(persons, setPersons, p.id)} />{p.displayName}
            </label>
          ))}
          {persons.length === 0 && <span className="muted small">All people</span>}
        </div>
        <div className="filter-group" aria-label="Type filter">
          <span className="filter-label">Type</span>
          {EVENT_TYPES.map((t) => (
            <label key={t} className={`chip ${types.includes(t) ? 'on' : ''}`}>
              <input type="checkbox" checked={types.includes(t)} onChange={() => toggle(types, setTypes, t)} />{TYPE_LABEL[t]}
            </label>
          ))}
          {types.length === 0 && <span className="muted small">All types</span>}
        </div>
        <div className="filter-group">
          <span className="filter-label">Views</span>
          <button className="small" onClick={() => { setPersons([]); setTypes([]); }}>Master (all)</button>
          {views.map((v) => (
            <span key={v.id} className="view-pill">
              <button className="small" onClick={() => { setPersons(v.person_ids); setTypes(v.types); }}>{v.name}</button>
              <button className="link small" aria-label={`Delete view ${v.name}`} onClick={async () => { await del(`/api/views/${v.id}`); setViews(await get('/api/views')); }}>×</button>
            </span>
          ))}
          <button className="small" onClick={saveView}>Save current view</button>
        </div>
      </section>
      <ErrorNote error={err} />
      <PlannerDecisions key={events.map((e) => e.id + e.start).join()} onChange={load} />
      {conflicts.length > 0 && (
        <section className="warn" aria-label="Scheduling conflicts">
          <strong>{conflicts.length} scheduling conflict{conflicts.length > 1 ? 's' : ''} this week</strong> (including events hidden by your filters)
          <ul className="small">
            {conflicts.map((c, i) => (
              <li key={i}>{nameOf(c.profileId)}: <a href={`#/event/${encodeURIComponent(c.a.id)}`}>{c.a.title}</a> ({fmtTime(c.a.start)}) overlaps {'busy' in c.b ? 'a private event' : <a href={`#/event/${encodeURIComponent(c.b.id)}`}>{c.b.title}</a>} ({fmtTime(c.b.start)})
                {(c.a.flexibility === 'flexible' || c.b.flexibility === 'flexible') ? ' — flexible item can be replanned' : ''}</li>
            ))}
          </ul>
        </section>
      )}

      <div className="week">
        {days.map((d) => {
          const dayEvents = events.filter((e) => new Date(e.start).toDateString() === d.toDateString());
          return (
            <div className="day" key={d.toISOString()}>
              <div className="day-head">{d.toLocaleDateString([], { weekday: 'short', day: 'numeric' })}</div>
              {dayEvents.map((e) => (
                <button key={e.id} className={`event type-${e.type}`} onClick={() => navigate(e.visitId ? `/visit/${e.visitId}` : `/event/${encodeURIComponent(e.id)}`)}>
                  <div className="event-time">{fmtTime(e.start)}–{fmtTime(e.end)}</div>
                  <div className="event-title">{e.title}</div>
                  <div className="event-meta">
                    {TYPE_LABEL[e.type]} · {e.flexibility === 'flexible' ? 'Flexible' : 'Fixed'}{e.recurring ? ' · repeats' : ''}
                  </div>
                  <div className="event-people">{e.participants.map((p) => nameOf(p.profileId) + (p.role === 'subject' ? ' (patient)' : '')).join(', ')}</div>
                </button>
              ))}
            </div>
          );
        })}
      </div>
      {creating && <EventForm onClose={() => setCreating(false)} onSaved={(r) => { setCreating(false); if (r.visitId) navigate(`/visit/${r.visitId}`); else load(); }} />}
    </div>
  );
}
