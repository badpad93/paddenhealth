import React, { useEffect, useState } from 'react';
import { EVENT_TYPES, get, post, TYPE_LABEL } from '../api';
import { ErrorNote, useApp } from '../App';

const pad = (n: number) => String(n).padStart(2, '0');
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function EventForm({ onClose, onSaved, defaults }: { onClose: () => void; onSaved: (r: { eventId: string; visitId: string | null }) => void; defaults?: Partial<{ type: string; subject: string; followUpOf: string; title: string; provider: string; specialty: string; location: string }> }) {
  const { me, profiles } = useApp();
  const editable = profiles.filter((p) => p.access.calendar === 'edit');
  const start0 = new Date(); start0.setDate(start0.getDate() + 1); start0.setHours(9, 0, 0, 0);
  const [f, setF] = useState({
    type: defaults?.type ?? 'appointment', title: defaults?.title ?? '', start: localInput(start0), durationMin: 45,
    subject: defaults?.subject ?? '', attendees: [] as string[], location: defaults?.location ?? '',
    provider: defaults?.provider ?? '', specialty: defaults?.specialty ?? '',
    flexibility: '' as '' | 'fixed' | 'flexible', flexWindow: 'same_day', flexStart: '', flexEnd: '',
    repeat: 'none', rrule: '', syncDestination: '', externalTitle: '',
  });
  const [dests, setDests] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => { get('/api/calendar-destinations').then(setDests, () => {}); }, []);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f, v: any) => setF({ ...f, [k]: v });
  const needsSubject = f.type === 'appointment' || f.type === 'medication';

  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    const start = new Date(f.start);
    const end = new Date(+start + f.durationMin * 60000);
    const dayCode = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][start.getDay()];
    const rrule = f.repeat === 'daily' ? 'FREQ=DAILY' : f.repeat === 'weekly' ? `FREQ=WEEKLY;BYDAY=${dayCode}` : f.repeat === 'weekdays' ? 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' : f.repeat === 'custom' ? f.rrule : null;
    try {
      const r = await post('/api/events', {
        type: f.type, title: f.title, start: start.toISOString(), end: end.toISOString(),
        location: f.location || null,
        subjectProfileId: needsSubject ? f.subject || me.profileId : null,
        participantIds: needsSubject ? f.attendees : f.attendees.length ? f.attendees : [me.profileId],
        ...(f.flexibility ? { flexibility: f.flexibility } : {}),
        ...(f.flexibility === 'flexible' ? { flexWindow: f.flexWindow, ...(f.flexWindow === 'custom' ? { flexStart: f.flexStart, flexEnd: f.flexEnd } : {}) } : {}),
        rrule,
        ...(f.syncDestination ? { syncDestination: f.syncDestination, externalTitle: f.externalTitle || null } : {}),
        ...(f.type === 'appointment' ? { visit: { provider: f.provider || undefined, specialty: f.specialty || undefined, location: f.location || undefined, followUpOf: defaults?.followUpOf } } : {}),
      });
      onSaved(r);
    } catch (e) { setErr(e); }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="New event">
      <form className="card modal" onSubmit={save}>
        <h2>{defaults?.followUpOf ? 'Schedule follow-up' : 'New event'}</h2>
        <div className="grid2">
          <label>Type
            <select value={f.type} onChange={(e) => set('type', e.target.value)}>
              {EVENT_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
            </select>
          </label>
          <label>Title<input value={f.title} onChange={(e) => set('title', e.target.value)} required placeholder={f.type === 'appointment' ? 'e.g. Pediatric checkup' : ''} /></label>
          <label>Starts<input type="datetime-local" value={f.start} onChange={(e) => set('start', e.target.value)} required /></label>
          <label>Duration (minutes)<input type="number" min={0} value={f.durationMin} onChange={(e) => set('durationMin', +e.target.value)} /></label>
          {needsSubject && (
            <label>{f.type === 'appointment' ? 'Patient' : 'For'}
              <select value={f.subject || me.profileId} onChange={(e) => set('subject', e.target.value)}>
                {editable.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}
              </select>
            </label>
          )}
          <label>Location<input value={f.location} onChange={(e) => set('location', e.target.value)} /></label>
          {f.type === 'appointment' && <>
            <label>Provider<input value={f.provider} onChange={(e) => set('provider', e.target.value)} /></label>
            <label>Specialty<input value={f.specialty} onChange={(e) => set('specialty', e.target.value)} /></label>
          </>}
        </div>
        <fieldset>
          <legend>{needsSubject ? 'Attending (calendar participants)' : 'People'}</legend>
          {editable.map((p) => (
            <label key={p.id} className="chip">
              <input type="checkbox" checked={f.attendees.includes(p.id)} onChange={() => set('attendees', f.attendees.includes(p.id) ? f.attendees.filter((x) => x !== p.id) : [...f.attendees, p.id])} />
              {p.displayName}
            </label>
          ))}
        </fieldset>
        <div className="grid2">
          <label>Scheduling
            <select value={f.flexibility} onChange={(e) => set('flexibility', e.target.value)}>
              <option value="">Default for type</option><option value="fixed">Fixed</option><option value="flexible">Flexible</option>
            </select>
          </label>
          {f.flexibility === 'flexible' && (
            <label>Can move within
              <select value={f.flexWindow} onChange={(e) => set('flexWindow', e.target.value)}>
                <option value="same_day">Same day</option><option value="week">This week</option><option value="custom">Custom dates</option>
              </select>
            </label>
          )}
          {f.flexibility === 'flexible' && f.flexWindow === 'custom' && <>
            <label>From<input type="date" value={f.flexStart} onChange={(e) => set('flexStart', e.target.value)} required /></label>
            <label>To<input type="date" value={f.flexEnd} onChange={(e) => set('flexEnd', e.target.value)} required /></label>
          </>}
          <label>Repeats
            <select value={f.repeat} onChange={(e) => set('repeat', e.target.value)}>
              <option value="none">Does not repeat</option><option value="daily">Daily</option><option value="weekly">Weekly</option>
              <option value="weekdays">Weekdays</option><option value="custom">Custom RRULE</option>
            </select>
          </label>
          {dests.length > 0 && <label>Also show in Google Calendar
            <select value={f.syncDestination} onChange={(e) => set('syncDestination', e.target.value)}>
              <option value="">Don't send</option>{dests.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>}
          {f.syncDestination && <label>Title shown in Google (discreet)<input value={f.externalTitle} onChange={(e) => set('externalTitle', e.target.value)} placeholder="Busy" /></label>}
          {f.repeat === 'custom' && <label>RRULE<input value={f.rrule} onChange={(e) => set('rrule', e.target.value)} placeholder="FREQ=WEEKLY;BYDAY=FR;COUNT=10" /></label>}
        </div>
        <ErrorNote error={err} />
        <div className="row end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" type="submit">Save</button>
        </div>
      </form>
    </div>
  );
}
