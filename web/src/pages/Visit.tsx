import React, { useEffect, useState } from 'react';
import { api, get, patch, post } from '../api';
import { ErrorNote, navigate, useApp } from '../App';
import { EventForm } from './EventForm';
import { fmtDate, fmtTime } from './Calendar';
import { ApplyPrescription } from './Medications';

const KIND_LABEL: Record<string, string> = {
  question: 'Questions', note: 'Notes', diagnosis: 'Documented diagnoses', instruction: 'Instructions', referral: 'Referrals',
  order: 'Orders', result: 'Results', prescription: 'Prescriptions', reminder: 'Reminders',
};
const KINDS = Object.keys(KIND_LABEL);

export function VisitPage({ id }: { id: string }) {
  const { profiles, nameOf } = useApp();
  const [v, setV] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [item, setItem] = useState({ kind: 'question', origin: '', body: '' });
  const [task, setTask] = useState({ title: '', ownerProfileId: '', dueDate: '' });
  const [followUp, setFollowUp] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [applying, setApplying] = useState<string | null>(null);
  const [attachTo, setAttachTo] = useState('');

  useEffect(() => { get(`/api/visits/${id}`).then(setV, setErr); }, [id, refresh]);
  if (err && !v) return <ErrorNote error={err} />;
  if (!v) return <div className="loading">Loading…</div>;
  const reload = () => setRefresh((x) => x + 1);
  const run = (fn: () => Promise<unknown>) => async () => { try { setErr(null); await fn(); reload(); } catch (e) { setErr(e); } };

  async function addItem(e: React.FormEvent) {
    e.preventDefault();
    await run(() => post(`/api/visits/${id}/items`, { kind: item.kind, body: item.body, ...(item.origin ? { origin: item.origin } : {}) }))();
    setItem({ ...item, body: '' });
  }
  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    await run(() => api('POST', `/api/visits/${id}/attachments${attachTo ? `?itemId=${attachTo}` : ''}`, fd))();
    e.target.value = '';
  }

  const byKind = (k: string) => v.items.filter((i: any) => i.kind === k);
  return (
    <div>
      <header className="page-head">
        <div>
          <div className="muted small"><a href={`#/profile/${v.subjectProfileId}`}>{nameOf(v.subjectProfileId)}</a> · Visit</div>
          <h1>{v.event?.title ?? 'Visit'}{v.provider ? ` — ${v.provider}` : ''}</h1>
          <div className="muted">
            {v.scheduledStart ? `${fmtDate(v.scheduledStart)} ${fmtTime(v.scheduledStart)}` : 'Not scheduled'}
            {v.specialty ? ` · ${v.specialty}` : ''}{v.location ? ` · ${v.location}` : ''} · <span className={`status status-${v.status}`}>{v.status}</span>
          </div>
          {v.followUpOf && <div className="small">Follow-up of <a href={`#/visit/${v.followUpOf.id}`}>visit on {fmtDate(v.followUpOf.scheduled_start)}</a></div>}
        </div>
        <div className="row">
          {v.event && <button onClick={() => navigate(`/event/${v.event.id}`)}>Calendar event</button>}
          {v.canEdit && <button onClick={() => setFollowUp(true)}>Schedule follow-up</button>}
          {v.canEdit && v.status !== 'completed' && <button onClick={run(() => patch(`/api/visits/${id}`, { status: 'completed' }))}>Mark completed</button>}
        </div>
      </header>
      <ErrorNote error={err} />

      <div className="cols">
        <div>
          {KINDS.map((k) => byKind(k).length > 0 && (
            <section key={k} className="card">
              <h3>{KIND_LABEL[k]}</h3>
              <ul className="items">
                {byKind(k).map((i: any) => (
                  <li key={i.id}>
                    <span className={`origin origin-${i.origin}`}>{i.origin === 'clinician' ? 'Clinician' : 'Family'}</span>
                    <span className="item-body">{i.body}</span>
                    {i.status && <span className="muted small"> · {i.status}</span>}
                    {k === 'prescription' && v.canEdit && i.status === 'proposed' && <>
                      <button className="link small" onClick={() => setApplying(applying === i.id ? null : i.id)}>Review &amp; apply to medication list</button>
                      <button className="link small" onClick={run(() => patch(`/api/visit-items/${i.id}`, { status: 'dismissed' }))}>Dismiss</button></>}
                    {applying === i.id && <ApplyPrescription item={i} profileId={v.subjectProfileId} onDone={() => { setApplying(null); reload(); }} />}
                    {v.attachments.filter((a: any) => a.visit_item_id === i.id).map((a: any) => <div key={a.id} className="small">📎 <a href={`/api/attachments/${a.id}`}>{a.filename}</a></div>)}
                    {k === 'question' && v.canEdit && i.status === 'open' && <button className="link small" onClick={run(() => patch(`/api/visit-items/${i.id}`, { status: 'answered' }))}>Mark answered</button>}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {v.canEdit && (
            <form className="card" onSubmit={addItem} aria-label="Add to visit">
              <h3>Add to visit</h3>
              <div className="row">
                <select aria-label="Kind" value={item.kind} onChange={(e) => setItem({ ...item, kind: e.target.value })}>
                  {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k].replace(/s$/, '')}</option>)}
                </select>
                <select aria-label="Source" value={item.origin} onChange={(e) => setItem({ ...item, origin: e.target.value })}>
                  <option value="">Default source</option><option value="family">Family note</option><option value="clinician">From clinician</option>
                </select>
              </div>
              <textarea aria-label="Text" value={item.body} onChange={(e) => setItem({ ...item, body: e.target.value })} required rows={3} />
              <button className="primary" type="submit">Add</button>
            </form>
          )}
        </div>
        <div>
          <section className="card">
            <h3>Tasks</h3>
            <ul className="items">
              {v.tasks.map((t: any) => (
                <li key={t.id}>
                  <label><input type="checkbox" disabled={!v.canEdit} checked={!!t.completed_at} onChange={run(() => patch(`/api/visit-tasks/${t.id}`, { done: !t.completed_at }))} /> {t.title}</label>
                  <span className="muted small"> {t.owner_profile_id ? `· ${nameOf(t.owner_profile_id)}` : ''}{t.due_date ? ` · due ${t.due_date}` : ''}</span>
                </li>
              ))}
              {!v.tasks.length && <li className="muted">No tasks</li>}
            </ul>
            {v.canEdit && (
              <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); await run(() => post(`/api/visits/${id}/tasks`, { title: task.title, ownerProfileId: task.ownerProfileId || null, dueDate: task.dueDate || null }))(); setTask({ title: '', ownerProfileId: '', dueDate: '' }); }}>
                <input aria-label="Task" placeholder="New task" value={task.title} onChange={(e) => setTask({ ...task, title: e.target.value })} required />
                <select aria-label="Owner" value={task.ownerProfileId} onChange={(e) => setTask({ ...task, ownerProfileId: e.target.value })}>
                  <option value="">No owner</option>{profiles.filter((p) => p.kind === 'adult').map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}
                </select>
                <input aria-label="Due" type="date" value={task.dueDate} onChange={(e) => setTask({ ...task, dueDate: e.target.value })} />
                <button type="submit">Add task</button>
              </form>
            )}
          </section>
          <section className="card">
            <h3>Documents</h3>
            <ul className="items">
              {v.attachments.map((a: any) => (
                <li key={a.id}><a href={`/api/attachments/${a.id}`}>{a.filename}</a> <span className="muted small">· {(a.size_bytes / 1024).toFixed(1)} KB · {fmtDate(a.created_at)}</span></li>
              ))}
              {!v.attachments.length && <li className="muted">No documents</li>}
            </ul>
            {v.canEdit && <label>Attach to<select aria-label="Attach to" value={attachTo} onChange={(e) => setAttachTo(e.target.value)}>
              <option value="">The visit</option>{v.items.filter((i: any) => ['result', 'order', 'referral', 'instruction', 'prescription'].includes(i.kind)).map((i: any) => <option key={i.id} value={i.id}>{i.kind}: {i.body.slice(0, 40)}</option>)}</select></label>}
            {v.canEdit && <label className="upload">Upload original document <input type="file" onChange={upload} accept=".pdf,.png,.jpg,.jpeg,.heic,.webp,.txt,.csv,.docx,.xlsx" /></label>}
          </section>
          <section className="card">
            <h3>Follow-ups</h3>
            <ul className="items">
              {v.followUps.map((f: any) => <li key={f.id}><a href={`#/visit/${f.id}`}>{f.scheduled_start ? fmtDate(f.scheduled_start) : 'Unscheduled'}{f.provider ? ` — ${f.provider}` : ''}</a> <span className="muted small">{f.status}</span></li>)}
              {!v.followUps.length && <li className="muted">None</li>}
            </ul>
          </section>
        </div>
      </div>
      {followUp && <EventForm onClose={() => setFollowUp(false)} onSaved={(r) => { setFollowUp(false); if (r.visitId) navigate(`/visit/${r.visitId}`); }}
        defaults={{ type: 'appointment', subject: v.subjectProfileId, followUpOf: v.id, title: `Follow-up: ${v.event?.title ?? 'visit'}`, provider: v.provider ?? '', specialty: v.specialty ?? '', location: v.location ?? '' }} />}
    </div>
  );
}
