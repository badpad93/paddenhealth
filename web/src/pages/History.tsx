import React, { useEffect, useState } from 'react';
import { get, post } from '../api';
import { ErrorNote } from '../App';

/** Durable change history: imports, sync and planner revisions, with undo where supported. */
export function HistoryPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => get('/api/history').then(setRows, setErr);
  useEffect(() => { load(); }, []);
  async function undo(r: any) {
    try {
      setErr(null);
      const url = r.kind === 'import' ? `/api/imports/${r.id}/undo` : `/api/planner/changes/${r.id}/undo`;
      const res = await post(url);
      setMsg(res.conflicts?.length ? `Undone with ${res.conflicts.length} item(s) kept because they were edited later.` : 'Undone.');
      load();
    } catch (e) { setErr(e); }
  }
  return (
    <div>
      <header className="page-head"><h1>Change history</h1></header>
      <ErrorNote error={err} />
      {msg && <div className="notice">{msg}</div>}
      <table className="table card">
        <thead><tr><th>When</th><th>Kind</th><th>Trigger</th><th>Reason</th><th>Status</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.created_at).toLocaleString()}</td><td>{r.kind}</td><td className="small">{r.trigger}</td><td className="small">{r.reason}</td>
              <td>{r.status}{r.undo_conflicts?.length ? <div className="conflict small">{r.undo_conflicts.map((c: any, i: number) => <div key={i}>{c.reason}</div>)}</div> : null}</td>
              <td>{(r.kind === 'import' || r.kind === 'planner') && r.status === 'applied' && <button className="small" onClick={() => undo(r)}>Undo</button>}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={6} className="muted">No changes recorded yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
