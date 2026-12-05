import React, { useEffect, useState } from 'react';
import { EVENT_TYPES, get, patch, post, TYPE_LABEL } from '../api';
import { ErrorNote, useApp } from '../App';

export function IntegrationsPage() {
  const { profiles, nameOf } = useApp();
  const [info, setInfo] = useState<any>(null);
  const [conflicts, setConflicts] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [reports, setReports] = useState<Record<string, any>>({});
  const load = async () => {
    try { setInfo(await get('/api/integrations/google')); setConflicts(await get('/api/sync-conflicts')); } catch (e) { setErr(e); }
  };
  useEffect(() => { load(); }, []);
  if (!info) return <ErrorNote error={err} />;
  const run = (fn: () => Promise<unknown>) => async () => { try { setErr(null); await fn(); await load(); } catch (e) { setErr(e); } };
  const fmt = (t: string | null) => (t ? new Date(t).toLocaleString() : 'never');

  return (
    <div>
      <header className="page-head"><h1>Integrations</h1></header>
      <ErrorNote error={err} />
      <section className="card">
        <h3>Google Calendar</h3>
        <p className="muted small">Only calendars you select are synced. Only scheduling fields (title, time, recurrence, cancellation) are exchanged;
          clinical notes, attachments, medication details, diagnoses and locations stay private. Events you send to Google use the discreet title you choose (default "Busy").
          A connection belongs to your own profile, whichever person you are viewing.</p>
        <div className="row">
          <button className="primary" disabled={!info.configured} onClick={run(async () => { const r = await post('/api/integrations/google/connect'); window.location.href = r.authUrl; })}>Connect Google account</button>
          {!info.configured && <span className="muted small">Google OAuth is not configured on this server.</span>}
          {info.fixtureAllowed && <button onClick={run(() => post('/api/integrations/google/fixture'))}>Add simulated account (fixture)</button>}
        </div>
      </section>

      {conflicts.length > 0 && (
        <section className="card">
          <h3>Sync conflicts</h3>
          {conflicts.map((c) => (
            <div key={c.id} className="conflict">
              <div><strong>{c.local.title}</strong> was changed both here and in {c.calendar}.</div>
              <div className="small">Tracker: {new Date(c.local.start).toLocaleString()} – {new Date(c.local.end).toLocaleTimeString()} {c.local.status === 'cancelled' ? '(cancelled)' : ''}</div>
              <div className="small">Google: {new Date(c.remote.start).toLocaleString()} – {new Date(c.remote.end).toLocaleTimeString()} {c.remote.status === 'cancelled' ? '(cancelled)' : ''}</div>
              <div className="row">
                <button onClick={run(() => post(`/api/sync-conflicts/${c.id}/resolve`, { resolution: 'keep_tracker' }))}>Keep tracker version</button>
                <button onClick={run(() => post(`/api/sync-conflicts/${c.id}/resolve`, { resolution: 'take_google' }))}>Use Google version</button>
              </div>
            </div>
          ))}
        </section>
      )}

      {info.connections.map((c: any) => (
        <section className="card" key={c.id}>
          <h3>{c.account_label} {c.fixture && <span className="badge sim">simulated fixture</span>}</h3>
          <table className="table">
            <thead><tr><th>Sync</th><th>Calendar</th><th>Access</th><th>Default person</th><th>Default type</th><th>Status</th><th /></tr></thead>
            <tbody>
              {c.sources.map((s: any) => (
                <tr key={s.id}>
                  <td><input type="checkbox" aria-label={`Sync ${s.name}`} checked={s.selected} onChange={run(() => patch(`/api/calendar-sources/${s.id}`, { selected: !s.selected }))} /></td>
                  <td>{s.name}</td>
                  <td>{['owner', 'writer'].includes(s.access_role) ? 'Two-way' : 'Read only'}</td>
                  <td>
                    <select value={s.default_profile_id ?? ''} onChange={(e) => run(() => patch(`/api/calendar-sources/${s.id}`, { defaultProfileId: e.target.value || null }))()}>
                      <option value="">Me</option>
                      {profiles.filter((p) => p.access.calendar === 'edit').map((p) => <option key={p.id} value={p.id}>{nameOf(p.id)}</option>)}
                    </select>
                  </td>
                  <td>
                    <select value={s.default_type} onChange={(e) => run(() => patch(`/api/calendar-sources/${s.id}`, { defaultType: e.target.value }))()}>
                      {EVENT_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
                    </select>
                  </td>
                  <td className="small">
                    <div>Last checked: {fmt(s.last_checked_at)}</div>
                    <div>Last success: {fmt(s.last_success_at)}</div>
                    {s.last_error && <div className="badge err">Error: {s.last_error}</div>}
                    {reports[s.id] && <div className="muted">+{reports[s.id].created} new, {reports[s.id].updated} updated, {reports[s.id].pushed + reports[s.id].inserted} sent, {reports[s.id].conflicts} conflicts</div>}
                  </td>
                  <td><button className="small" disabled={!s.selected} onClick={run(async () => { const r = await post(`/api/calendar-sources/${s.id}/sync`); setReports((x) => ({ ...x, [s.id]: r })); })}>Sync now</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
