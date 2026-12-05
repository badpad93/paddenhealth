import React, { useEffect, useState } from 'react';
import { get, patch, TYPE_LABEL } from '../api';
import { ErrorNote, navigate, useApp } from '../App';
import { fmtDate, fmtTime } from './Calendar';

const pad = (n: number) => String(n).padStart(2, '0');
const localInput = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** View/edit a single event or one occurrence of a series. `id` may be an occurrence id (eventId:originalStart). */
export function EventPage({ id }: { id: string }) {
  const { nameOf } = useApp();
  const [ev, setEv] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [start, setStart] = useState('');
  const [title, setTitle] = useState('');
  const isOccurrence = id.includes(':');
  const [occStart, setOccStart] = useState<string | null>(null);
  const [dests, setDests] = useState<{ id: string; name: string }[]>([]);
  const [dest, setDest] = useState('');
  const [extTitle, setExtTitle] = useState('');
  useEffect(() => { get('/api/calendar-destinations').then(setDests, () => {}); }, []);

  useEffect(() => {
    get(`/api/events/${encodeURIComponent(id)}`).then((e) => {
      const s = isOccurrence ? id.slice(id.indexOf(':') + 1) : e.start;
      const dur = +new Date(e.end) - +new Date(e.start);
      setEv({ ...e, start: s, end: new Date(+new Date(s) + dur).toISOString() });
      setOccStart(isOccurrence ? s : null);
      setStart(localInput(s)); setTitle(e.title); setDest(e.syncDestination ?? ''); setExtTitle(e.externalTitle ?? '');
    }, setErr);
  }, [id]);
  if (err && !ev) return <ErrorNote error={err} />;
  if (!ev) return <div className="loading">Loading…</div>;

  async function save(scope: 'occurrence' | 'series') {
    try {
      const body: any = { title, scope, expectedVersion: ev.version };
      if (ev.source !== 'google' && (dest !== (ev.syncDestination ?? '') || extTitle !== (ev.externalTitle ?? ''))) { body.syncDestination = dest || null; body.externalTitle = extTitle || null; }
      if (localInput(ev.start) !== start) body.start = new Date(start).toISOString();
      if (scope === 'series' && body.start) {
        // Shift the series start by the same delta.
        const delta = +new Date(start) - +new Date(ev.start);
        const master = await get(`/api/events/${ev.eventId}`);
        body.start = new Date(+new Date(master.start) + delta).toISOString();
      }
      await patch(`/api/events/${encodeURIComponent(id)}`, body);
      navigate('/calendar');
    } catch (e) { setErr(e); }
  }
  async function cancel(scope: 'occurrence' | 'series') {
    try { await patch(`/api/events/${encodeURIComponent(id)}`, { status: 'cancelled', scope }); navigate('/calendar'); } catch (e) { setErr(e); }
  }

  return (
    <div>
      <header className="page-head">
        <div>
          <div className="muted small">{TYPE_LABEL[ev.type]} · {ev.flexibility === 'flexible' ? `Flexible (${ev.flexWindow?.replace('_', ' ')}: ${ev.flexStart} – ${ev.flexEnd})` : 'Fixed'}{ev.recurring ? ' · repeating' : ''}{ev.source !== 'manual' ? ` · from ${ev.source}` : ''}</div>
          <h1>{ev.title}</h1>
          <div className="muted">{fmtDate(ev.start)} {fmtTime(ev.start)}–{fmtTime(ev.end)} · {ev.participants.map((p: any) => nameOf(p.profileId)).join(', ')}</div>
        </div>
        {ev.visitId && <button onClick={() => navigate(`/visit/${ev.visitId}`)}>Open visit</button>}
      </header>
      <ErrorNote error={err} />
      {ev.canEdit ? (
        <section className="card">
          <h3>Edit</h3>
          <div className="grid2">
            <label>Title<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
            <label>Starts (duration is kept)<input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} /></label>
            {ev.source !== 'google' && dests.length > 0 && <label>Show in Google Calendar
              <select value={dest} onChange={(e) => setDest(e.target.value)}><option value="">Don't send</option>{dests.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
            </label>}
            {dest && <label>Title shown in Google (discreet)<input value={extTitle} onChange={(e) => setExtTitle(e.target.value)} placeholder="Busy" /></label>}
          </div>
          <div className="row">
            {ev.recurring ? <>
              <button className="primary" onClick={() => save('occurrence')}>Save this occurrence</button>
              <button onClick={() => save('series')}>Save whole series</button>
              <button className="danger" onClick={() => cancel('occurrence')}>Cancel this occurrence</button>
            </> : <>
              <button className="primary" onClick={() => save('occurrence')}>Save</button>
              <button className="danger" onClick={() => cancel('occurrence')}>Cancel event</button>
            </>}
          </div>
          {occStart && <p className="muted small">Occurrence originally at {fmtDate(occStart)} {fmtTime(occStart)}</p>}
        </section>
      ) : <p className="muted">You can view this event but not edit it.</p>}
    </div>
  );
}
