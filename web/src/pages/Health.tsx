import React, { useEffect, useMemo, useState } from 'react';
import { api, get, post } from '../api';
import { ErrorNote } from '../App';

const fmt = (t: string | null) => (t ? new Date(t).toLocaleString() : 'never');

/** Single-series daily trend: 2px line, hover crosshair + tooltip, recessive grid, table view. */
function TrendChart({ points, unit, title }: { points: { day: string; avg: number; min: number; max: number; n: number }[]; unit: string; title: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  if (!points.length) return <p className="muted">No data received for this selection.</p>;
  const W = 640, H = 200, P = { l: 48, r: 12, t: 12, b: 28 };
  const vals = points.flatMap((p) => [p.min, p.max]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const x = (i: number) => P.l + (points.length === 1 ? (W - P.l - P.r) / 2 : (i / (points.length - 1)) * (W - P.l - P.r));
  const y = (v: number) => P.t + (1 - (v - lo) / (hi - lo)) * (H - P.t - P.b);
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.avg).toFixed(1)}`).join(' ');
  const h = hover !== null ? points[hover] : null;
  return (
    <figure className="chart">
      <figcaption className="row"><strong>{title}</strong><span className="muted small">daily average, {unit}</span>
        <button className="small link" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show table'}</button></figcaption>
      {table ? (
        <table className="table"><thead><tr><th>Day</th><th>Average</th><th>Min</th><th>Max</th><th>Readings</th></tr></thead>
          <tbody>{points.map((p) => <tr key={p.day}><td>{p.day}</td><td>{+p.avg.toFixed(2)}</td><td>{p.min}</td><td>{p.max}</td><td>{p.n}</td></tr>)}</tbody></table>
      ) : (
        <div style={{ position: 'relative' }}>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${title} trend`}
            onMouseLeave={() => setHover(null)}
            onMouseMove={(e) => {
              const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
              const px = ((e.clientX - r.left) / r.width) * W;
              let best = 0; points.forEach((_, i) => { if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i; });
              setHover(best);
            }}>
            {ticks.map((t) => <g key={t}><line x1={P.l} x2={W - P.r} y1={y(t)} y2={y(t)} stroke="#e6e9ef" /><text x={P.l - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#5d6779">{+t.toFixed(1)}</text></g>)}
            <text x={P.l} y={H - 8} fontSize="11" fill="#5d6779">{points[0].day}</text>
            <text x={W - P.r} y={H - 8} fontSize="11" fill="#5d6779" textAnchor="end">{points[points.length - 1].day}</text>
            <path d={path} fill="none" stroke="#2f6fdf" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {points.length === 1 && <circle cx={x(0)} cy={y(points[0].avg)} r={4} fill="#2f6fdf" />}
            {h && hover !== null && <>
              <line x1={x(hover)} x2={x(hover)} y1={P.t} y2={H - P.b} stroke="#b7c0cf" />
              <circle cx={x(hover)} cy={y(h.avg)} r={5} fill="#2f6fdf" stroke="#fff" strokeWidth={2} />
            </>}
          </svg>
          {h && hover !== null && (
            <div className="tooltip" style={{ left: `${(x(hover) / W) * 100}%` }}>
              <div><strong>{h.day}</strong></div>
              <div>Avg {+h.avg.toFixed(2)} {unit}</div>
              <div className="muted">Range {h.min}–{h.max} · {h.n} reading{h.n > 1 ? 's' : ''}</div>
            </div>
          )}
        </div>
      )}
    </figure>
  );
}

export function HealthSection({ profileId, canEdit }: { profileId: string; canEdit: boolean }) {
  const [devices, setDevices] = useState<any[]>([]);
  const [summary, setSummary] = useState<any[]>([]);
  const [sel, setSel] = useState<{ metric: string; unit: string | null; source: string | null; label: string } | null>(null);
  const [points, setPoints] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [manual, setManual] = useState({ metric: 'weight', value: '', unit: 'lb', when: '' });
  const [pv, setPv] = useState<any>(null);
  const [keep, setKeep] = useState<number[]>([]);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [mapping, setMapping] = useState({ dateFormat: 'auto', unit: '', metric: '' });

  const load = async () => {
    try {
      setDevices(await get(`/api/devices?profileId=${profileId}`));
      setSummary(await get(`/api/measurements/summary?profileId=${profileId}`));
    } catch (e) { setErr(e); }
  };
  useEffect(() => { load(); setSel(null); setPv(null); }, [profileId]);
  useEffect(() => {
    if (!sel) return;
    const qs = new URLSearchParams({ profileId, metric: sel.metric });
    if (sel.unit) qs.set('unit', sel.unit);
    if (sel.source) qs.set('source', sel.source);
    get(`/api/measurements/trend?${qs}`).then(setPoints, setErr);
  }, [sel?.metric, sel?.unit, sel?.source]);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]; if (!f) return;
    const fd = new FormData();
    fd.append('profileId', profileId);
    const m: any = { dateFormat: mapping.dateFormat };
    if (mapping.unit) m.unit = mapping.unit;
    if (mapping.metric) m.metric = mapping.metric;
    fd.append('mapping', JSON.stringify(m));
    fd.append('file', f);
    try { setErr(null); setImportMsg(null); setKeep([]); setPv(await api('POST', '/api/imports/preview', fd)); } catch (er) { setErr(er); }
    e.target.value = '';
  }

  const totals = useMemo(() => summary.reduce((a, s) => a + s.n, 0), [summary]);
  return (
    <>
      <ErrorNote error={err} />
      <section className="card">
        <h3>Connected devices</h3>
        {!devices.length && <p className="muted">No phone connected. Install the iPhone app, sign in, read the visibility notice and connect.</p>}
        {devices.map((d) => (
          <div key={d.id}>
            <div><strong>{d.device_name}</strong> {d.simulated ? <span className="badge sim">simulated</span> : <span className="badge">device</span>}</div>
            <table className="table small">
              <thead><tr><th>Type</th><th>Last checked</th><th>Latest measurement</th><th>Pending uploads</th><th>Errors</th><th>History</th></tr></thead>
              <tbody>{d.types.map((t: any) => (
                <tr key={t.typeIdentifier}>
                  <td>{t.label}</td><td>{fmt(t.lastChecked)}</td>
                  <td>{t.state === 'No data received' ? <span className="muted">No data received</span> : fmt(t.latestMeasurement)}</td>
                  <td>{t.pendingUploads}</td><td>{t.error ? <span className="badge err">{t.error}</span> : '—'}</td>
                  <td>{t.backfillComplete ? 'Backfill complete' : 'Backfilling'}</td>
                </tr>))}</tbody>
            </table>
          </div>
        ))}
      </section>

      <section className="card">
        <h3>Measurements <span className="muted small">({totals} readings)</span></h3>
        {!summary.length && <p className="muted">No data received.</p>}
        <div className="row wrap">
          {summary.map((s) => {
            const on = sel && sel.metric === s.metric && sel.unit === s.unit && sel.source === s.source_name;
            return <button key={`${s.metric}|${s.unit}|${s.source_name}`} className={`small ${on ? 'primary' : ''}`}
              onClick={() => setSel({ metric: s.metric, unit: s.unit, source: s.source_name, label: s.label })}>
              {s.label} · {s.unit ?? '—'} · {s.source_name ?? 'unknown source'} ({s.n})</button>;
          })}
        </div>
        {sel && <TrendChart points={points} unit={sel.unit ?? ''} title={`${sel.label}${sel.source ? ` — ${sel.source}` : ''}`} />}
        <div className="row small">
          <a href={`/api/measurements/export?profileId=${profileId}&format=xlsx`}>Export XLSX</a>
          <a href={`/api/measurements/export?profileId=${profileId}&format=csv`}>Export CSV</a>
        </div>
      </section>

      {canEdit && (
        <section className="card">
          <h3>Add a reading</h3>
          <form className="row wrap" onSubmit={async (e) => {
            e.preventDefault();
            try { await post('/api/measurements', { profileId, metric: manual.metric, value: Number(manual.value), unit: manual.unit || null, start: new Date(manual.when || Date.now()).toISOString() }); setManual({ ...manual, value: '' }); load(); } catch (er) { setErr(er); }
          }}>
            <input aria-label="Metric" value={manual.metric} onChange={(e) => setManual({ ...manual, metric: e.target.value })} placeholder="metric (e.g. weight)" />
            <input aria-label="Value" value={manual.value} onChange={(e) => setManual({ ...manual, value: e.target.value })} required inputMode="decimal" placeholder="value" />
            <input aria-label="Unit" value={manual.unit} onChange={(e) => setManual({ ...manual, unit: e.target.value })} placeholder="unit" />
            <input aria-label="When" type="datetime-local" value={manual.when} onChange={(e) => setManual({ ...manual, when: e.target.value })} />
            <button type="submit">Add</button>
          </form>
        </section>
      )}

      {canEdit && (
        <section className="card">
          <h3>Import</h3>
          <p className="small muted">CSV, XLSX, or Apple Health <code>export.xml</code> (unzip the export first). Templates:{' '}
            <a href="/api/imports/template.csv">CSV</a> · <a href="/api/imports/template.xlsx">XLSX</a>. Original units are kept as entered.</p>
          <div className="row wrap">
            <label>Date format<select value={mapping.dateFormat} onChange={(e) => setMapping({ ...mapping, dateFormat: e.target.value })}>
              <option value="auto">Automatic (ISO / US)</option><option value="MM/dd/yyyy">MM/DD/YYYY</option><option value="dd/MM/yyyy">DD/MM/YYYY</option><option value="yyyy-MM-dd">YYYY-MM-DD</option></select></label>
            <label>Metric if the file has none<input value={mapping.metric} onChange={(e) => setMapping({ ...mapping, metric: e.target.value })} placeholder="e.g. weight" /></label>
            <label>Unit if blank<input value={mapping.unit} onChange={(e) => setMapping({ ...mapping, unit: e.target.value })} placeholder="e.g. lb" /></label>
            <label>File<input type="file" aria-label="Import file" accept=".csv,.xlsx,.xml" onChange={onFile} /></label>
          </div>
          {pv && (
            <div className="import-preview">
              <p><strong>{pv.total}</strong> rows: {pv.counts.ok} new · {pv.counts.already_imported} already imported · {pv.counts.overlaps_healthkit} already received from iPhone · {pv.counts.duplicate_in_file} need review · {pv.counts.error} with errors</p>
              {pv.errors.length > 0 && <details open><summary>Row errors</summary><ul className="small">{pv.errors.map((r: any) => <li key={r.row}>Row {r.row}: {r.errors.join('; ')}</li>)}</ul></details>}
              {pv.duplicates.length > 0 && <details open><summary>Duplicate review — identical to an earlier row in this file</summary>
                <ul className="small">{pv.duplicates.map((r: any) => (
                  <li key={r.row}><label className="chip"><input type="checkbox" checked={keep.includes(r.row)} onChange={() => setKeep(keep.includes(r.row) ? keep.filter((x) => x !== r.row) : [...keep, r.row])} />
                    Row {r.row} ({r.label} {r.value ?? r.valueText} {r.unit} at {new Date(r.start).toLocaleString()}) is a separate genuine reading (same as row {r.duplicateOfRow})</label></li>))}</ul></details>}
              <table className="table small"><thead><tr><th>Row</th><th>Metric</th><th>Value</th><th>Unit</th><th>Start</th><th>Source</th><th>Status</th></tr></thead>
                <tbody>{pv.sample.slice(0, 15).map((r: any) => <tr key={r.row}><td>{r.row}</td><td>{r.label}</td><td>{r.value ?? r.valueText}</td><td>{r.unit}</td><td>{r.start ? new Date(r.start).toLocaleString() : '—'}</td><td>{r.sourceName}</td><td>{r.status.replace(/_/g, ' ')}</td></tr>)}</tbody></table>
              <div className="row">
                <button className="primary" onClick={async () => {
                  try { const r = await post(`/api/imports/${pv.previewId}/commit`, { keepDuplicateRows: keep }); setImportMsg(`Imported ${r.inserted} reading(s). You can undo this batch from Change history.`); setPv(null); load(); } catch (er) { setErr(er); }
                }}>Import {pv.counts.ok + keep.length} reading(s)</button>
                <button onClick={() => setPv(null)}>Discard</button>
              </div>
            </div>
          )}
          {importMsg && <div className="notice">{importMsg}</div>}
        </section>
      )}
    </>
  );
}
