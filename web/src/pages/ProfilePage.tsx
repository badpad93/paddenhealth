import React, { useEffect, useState } from 'react';
import { get } from '../api';
import { ErrorNote, useApp } from '../App';
import { fmtDate } from './Calendar';
import { HealthSection } from './Health';
import { GoalsSection } from './Goals';
import { PlannerPanel } from './Planner';
import { MedicationsSection } from './Medications';

export function ProfilePage({ id }: { id: string }) {
  const { profiles } = useApp();
  const p = profiles.find((x) => x.id === id);
  const [visits, setVisits] = useState<any[] | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    setVisits(null); setErr(null);
    if (p?.access.visits) get(`/api/profiles/${id}/visits`).then(setVisits, setErr);
  }, [id, p?.access.visits]);
  if (!p) return <div className="muted">Unknown person.</div>;
  return (
    <div>
      <header className="page-head">
        <div>
          <h1>{p.displayName}</h1>
          <div className="muted">{p.kind === 'managed' ? 'Managed profile' : 'Adult'} · {p.timeZone}</div>
        </div>
        <div className="row"><a className="button" href={`#/calendar`}>Calendar</a></div>
      </header>
      <ErrorNote error={err} />
      <section className="card">
        <h3>Clinical history</h3>
        {!p.access.visits && <p className="muted">You do not have access to {p.displayName}'s visits.</p>}
        {visits && visits.length === 0 && <p className="muted">No visits yet.</p>}
        {visits && visits.length > 0 && (
          <table className="table">
            <thead><tr><th>Date</th><th>Provider</th><th>Specialty</th><th>Status</th><th>Clinical items</th></tr></thead>
            <tbody>
              {visits.map((v) => (
                <tr key={v.id}>
                  <td><a href={`#/visit/${v.id}`}>{v.scheduled_start ? fmtDate(v.scheduled_start) : '—'}</a>{v.follow_up_of ? <span className="muted small"> (follow-up)</span> : null}</td>
                  <td>{v.provider ?? '—'}</td><td>{v.specialty ?? '—'}</td><td>{v.status}</td>
                  <td className="small">{(v.clinical ?? []).map((c: any) => `${c.kind}: ${c.body}`).join(' · ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {p.access.medications && <MedicationsSection profileId={id} canEdit={p.access.medications === 'edit'} />}
      {p.access.fitness && <GoalsSection profileId={id} canEdit={p.access.fitness === 'edit'} />}
      {p.access.fitness && <PlannerPanel profileId={id} canEdit={p.access.fitness === 'edit'} />}
      <h2>Health data</h2>
      {p.access.measurements ? <HealthSection profileId={id} canEdit={p.access.measurements === 'edit'} /> : <p className="muted">You do not have access to {p.displayName}'s health data.</p>}
    </div>
  );
}
