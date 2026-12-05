import React, { useEffect, useState } from 'react';
import { get, post } from '../api';
import { ErrorNote } from '../App';

const today = () => new Date().toLocaleDateString('en-CA');
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const schedText = (s: any) => s ? `${s.dose} at ${s.times.join(', ')}${s.days_of_week ? ` on ${s.days_of_week.map((d: number) => DAYS[d - 1]).join('/')}` : ' daily'}` : 'no schedule';

export function ScheduleFields({ value, onChange }: { value: any; onChange: (v: any) => void }) {
  return (
    <div className="grid2">
      <label>Starts on<input type="date" value={value.effectiveFrom} onChange={(e) => onChange({ ...value, effectiveFrom: e.target.value })} required /></label>
      <label>Dose<input value={value.dose} onChange={(e) => onChange({ ...value, dose: e.target.value })} required placeholder="e.g. 1 tablet" /></label>
      <label>Times (comma separated, 24h)<input value={value.times} onChange={(e) => onChange({ ...value, times: e.target.value })} required placeholder="08:00, 20:00" /></label>
      <label className="chip"><input type="checkbox" checked={value.reminders} onChange={(e) => onChange({ ...value, reminders: e.target.checked })} />Calendar reminders</label>
    </div>
  );
}
export const emptySchedule = () => ({ effectiveFrom: today(), dose: '', times: '08:00', reminders: true });
export const scheduleBody = (s: any) => ({ effectiveFrom: s.effectiveFrom, dose: s.dose, times: String(s.times).split(',').map((t: string) => t.trim()).filter(Boolean), reminders: s.reminders });

/** Medication list for one person: current effective schedule, revisions, refills and history. */
export function MedicationsSection({ profileId, canEdit }: { profileId: string; canEdit: boolean }) {
  const [meds, setMeds] = useState<any[]>([]);
  const [open, setOpen] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [form, setForm] = useState({ name: '', strength: '', supplyDays: '', refills: '', schedule: emptySchedule() });
  const [rev, setRev] = useState({ ...emptySchedule(), reason: '' });
  const load = () => get<any[]>(`/api/profiles/${profileId}/medications`).then(setMeds, setErr);
  useEffect(() => { load(); }, [profileId]);
  const show = (id: string) => get(`/api/medications/${id}`).then(setOpen, setErr);
  const run = async (f: () => Promise<unknown>) => { try { setErr(null); await f(); load(); if (open) show(open.id); } catch (e) { setErr(e); } };

  return (
    <section className="card" aria-label="Medications">
      <h3>Medications</h3>
      <ErrorNote error={err} />
      <ul className="items">
        {meds.map((m) => (
          <li key={m.id}>
            <button className="link" onClick={() => show(m.id)}><strong>{m.name}</strong>{m.strength ? ` ${m.strength}` : ''}</button>
            <span className="muted small"> · {m.status === 'stopped' ? `stopped ${m.stopped_on}` : schedText(m.current)}{m.next_refill_due ? ` · refill due ${m.next_refill_due}` : ''}</span>
          </li>
        ))}
        {!meds.length && <li className="muted">No medications.</li>}
      </ul>
      {open && (
        <div className="card inset" aria-label={`Medication ${open.name}`}>
          <h4>{open.name} {open.strength}</h4>
          {open.instructions && <p><span className="origin origin-clinician">Clinician</span> {open.instructions}</p>}
          {open.sourceVisitId && <p className="small">From <a href={`#/visit/${open.sourceVisitId}`}>visit</a>{open.prescriber ? ` with ${open.prescriber}` : ''}</p>}
          <table className="table small"><thead><tr><th>From</th><th>To</th><th>Schedule</th><th>Reason</th></tr></thead>
            <tbody>{open.schedules.map((s: any) => <tr key={s.id}><td>{s.effective_from}</td><td>{s.effective_to ?? '—'}</td><td>{schedText(s)}</td><td>{s.reason ?? ''}</td></tr>)}</tbody></table>
          <h4>History</h4>
          <ul className="small">{open.history.map((h: any, i: number) => <li key={i}>{new Date(h.at).toLocaleDateString()} — {h.kind.replace('_', ' ')}{h.detail?.reason ? `: ${h.detail.reason}` : ''}{h.visit_id ? <> (<a href={`#/visit/${h.visit_id}`}>visit</a>)</> : null}</li>)}</ul>
          {canEdit && open.status === 'active' && (
            <>
              <form onSubmit={(e) => { e.preventDefault(); run(() => post(`/api/medications/${open.id}/schedules`, { ...scheduleBody(rev), reason: rev.reason || null })); }} aria-label="Change schedule">
                <h4>Change schedule (from a date; earlier doses are kept as they were)</h4>
                <ScheduleFields value={rev} onChange={(v) => setRev({ ...rev, ...v })} />
                <label>Reason<input value={rev.reason} onChange={(e) => setRev({ ...rev, reason: e.target.value })} /></label>
                <button type="submit">Save change</button>
              </form>
              <div className="row">
                <button onClick={() => run(() => post(`/api/medications/${open.id}/refills`, { filledOn: today() }))}>Record refill today</button>
                <button onClick={() => { if (confirm(`Stop ${open.name} today?`)) run(() => post(`/api/medications/${open.id}/stop`, { stoppedOn: today() })); }}>Stop</button>
              </div>
            </>
          )}
        </div>
      )}
      {canEdit && (
        <form aria-label="New medication" onSubmit={(e) => { e.preventDefault(); run(async () => {
          await post('/api/medications', { profileId, name: form.name, strength: form.strength || null, supplyDays: form.supplyDays ? Number(form.supplyDays) : null,
            refillsRemaining: form.refills ? Number(form.refills) : null, schedule: form.schedule.dose ? scheduleBody(form.schedule) : undefined });
          setForm({ name: '', strength: '', supplyDays: '', refills: '', schedule: emptySchedule() });
        }); }}>
          <h4>Add medication</h4>
          <div className="grid2">
            <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
            <label>Strength<input value={form.strength} onChange={(e) => setForm({ ...form, strength: e.target.value })} /></label>
            <label>Days per fill<input value={form.supplyDays} onChange={(e) => setForm({ ...form, supplyDays: e.target.value })} /></label>
            <label>Refills remaining<input value={form.refills} onChange={(e) => setForm({ ...form, refills: e.target.value })} /></label>
          </div>
          <ScheduleFields value={form.schedule} onChange={(v) => setForm({ ...form, schedule: v })} />
          <button className="primary" type="submit">Add medication</button>
        </form>
      )}
      <p className="muted small">Dose logging by caregivers is a proposal awaiting household confirmation and is not enabled.</p>
    </section>
  );
}

/** Confirmation step for a prescription recorded at a visit; nothing changes on the list until this is submitted. */
export function ApplyPrescription({ item, profileId, onDone }: { item: any; profileId: string; onDone: () => void }) {
  const [meds, setMeds] = useState<any[]>([]);
  const [action, setAction] = useState<'start' | 'change' | 'stop'>('start');
  const [medId, setMedId] = useState('');
  const [name, setName] = useState(item.data?.name ?? '');
  const [strength, setStrength] = useState(item.data?.strength ?? '');
  const [sched, setSched] = useState({ ...emptySchedule(), dose: item.data?.dose ?? '', times: (item.data?.times ?? ['08:00']).join(', ') });
  const [stoppedOn, setStoppedOn] = useState(today());
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { get<any[]>(`/api/profiles/${profileId}/medications`).then((m) => setMeds(m.filter((x) => x.status === 'active')), setErr); }, [profileId]);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    try {
      await post(`/api/visit-items/${item.id}/apply`, action === 'start' ? { action, name, strength: strength || null, schedule: scheduleBody(sched) }
        : action === 'change' ? { action, medicationId: medId, schedule: scheduleBody(sched) } : { action, medicationId: medId, stoppedOn });
      onDone();
    } catch (er) { setErr(er); }
  }
  return (
    <form className="card inset" onSubmit={submit} aria-label="Confirm prescription">
      <p className="small">Review before it changes the medication list: <em>{item.body}</em></p>
      <ErrorNote error={err} />
      <select aria-label="Action" value={action} onChange={(e) => setAction(e.target.value as any)}>
        <option value="start">Start a new medication</option><option value="change">Change an existing one</option><option value="stop">Stop an existing one</option>
      </select>
      {action !== 'start' && <select aria-label="Medication" value={medId} onChange={(e) => setMedId(e.target.value)} required>
        <option value="">Choose…</option>{meds.map((m) => <option key={m.id} value={m.id}>{m.name} {m.strength ?? ''}</option>)}</select>}
      {action === 'start' && <div className="grid2"><label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label>Strength<input value={strength} onChange={(e) => setStrength(e.target.value)} /></label></div>}
      {action !== 'stop' ? <ScheduleFields value={sched} onChange={setSched} /> : <label>Stop on<input type="date" value={stoppedOn} onChange={(e) => setStoppedOn(e.target.value)} /></label>}
      <button className="primary" type="submit">Confirm and apply</button>
    </form>
  );
}
