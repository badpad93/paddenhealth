// Spreadsheet (CSV/XLSX) and Apple Health export.xml import: preview -> duplicate review -> commit -> batch undo.
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { DateTime } from 'luxon';
import type { Db } from './db';
import { many, one, tx } from './db';
import { Access, assertCan } from './authz';
import { badRequest, notFound } from './errors';
import { openChangeSet, setSummary } from './history';
import { metricLabel, resolveMetric } from './metrics';
import { contentKey } from './health';
import { csvRow } from './util';

export const TEMPLATE_COLUMNS = ['metric', 'value', 'unit', 'start', 'end', 'source', 'source_id', 'note'] as const;
const TEMPLATE_EXAMPLES = [
  ['weight', '152.4', 'lb', '2027-01-05 07:30', '', 'Bathroom scale', '', 'fictional example row'],
  ['HKQuantityTypeIdentifierBloodGlucose', '96', 'mg/dL', '2027-01-05 08:10', '', 'Meter', 'meter-0001', ''],
];

export interface Mapping {
  columns: Partial<Record<'metric' | 'value' | 'unit' | 'start' | 'end' | 'date' | 'time' | 'source' | 'sourceId', string>>;
  metric?: string;          // fixed metric when the sheet has no metric column
  unit?: string;            // default unit when the sheet has no unit column / blank cell
  dateFormat?: 'auto' | 'MM/dd/yyyy' | 'dd/MM/yyyy' | 'yyyy-MM-dd';
  timeZone?: string;
}

export interface PreviewRow {
  row: number; metric: string; label: string; kind: string; value: number | null; unit: string | null; valueText: string | null;
  start: string | null; end: string | null; sourceName: string | null; externalId: string | null;
  status: 'ok' | 'error' | 'already_imported' | 'duplicate_in_file' | 'overlaps_healthkit';
  errors: string[]; dedupeKey: string; contentKey: string; duplicateOfRow?: number;
}

type Raw = Record<string, unknown>;

async function readTable(filename: string, bytes: Buffer): Promise<{ origin: 'csv' | 'xlsx'; headers: string[]; rows: Raw[] }> {
  if (/\.xlsx$/i.test(filename)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as any);
    const ws = wb.worksheets[0];
    if (!ws) throw badRequest('Workbook has no sheets');
    const headers: string[] = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { headers[col - 1] = String(cell.text ?? '').trim(); });
    const rows: Raw[] = [];
    ws.eachRow({ includeEmpty: false }, (r, n) => {
      if (n === 1) return;
      const o: Raw = { __row: n };
      headers.forEach((h, i) => { const v = r.getCell(i + 1).value as any; o[h] = v && typeof v === 'object' && 'result' in v ? v.result : v && typeof v === 'object' && 'text' in v ? v.text : v; });
      rows.push(o);
    });
    return { origin: 'xlsx', headers, rows };
  }
  const text = bytes.toString('utf8').replace(/^﻿/, '');
  const recs: string[][] = parseCsv(text, { relax_column_count: true, skip_empty_lines: true });
  if (!recs.length) throw badRequest('File is empty');
  const headers = recs[0].map((h) => h.trim());
  return { origin: 'csv', headers, rows: recs.slice(1).map((r, i) => Object.fromEntries([['__row', i + 2], ...headers.map((h, j) => [h, r[j]])])) };
}

export function guessMapping(headers: string[]): Mapping['columns'] {
  const find = (...names: string[]) => headers.find((h) => names.includes(h.toLowerCase().replace(/[\s-]+/g, '_')));
  return {
    metric: find('metric', 'type', 'measurement'), value: find('value', 'reading', 'amount'), unit: find('unit', 'units'),
    start: find('start', 'start_time', 'datetime', 'timestamp', 'date_time'), end: find('end', 'end_time'),
    date: find('date', 'day'), time: find('time'), source: find('source', 'device', 'source_name'), sourceId: find('source_id', 'id', 'uuid'),
  };
}

function parseWhen(v: unknown, timeV: unknown, fmt: Mapping['dateFormat'], tz: string): DateTime | null {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) {
    // Spreadsheet cells carry wall-clock time; interpret it in the chosen time zone.
    const d = DateTime.fromObject({ year: v.getUTCFullYear(), month: v.getUTCMonth() + 1, day: v.getUTCDate(), hour: v.getUTCHours(), minute: v.getUTCMinutes(), second: v.getUTCSeconds() }, { zone: tz });
    return d.isValid ? d : null;
  }
  let s = String(v).trim();
  if (timeV !== undefined && timeV !== null && timeV !== '') s += ` ${timeV instanceof Date ? `${timeV.getUTCHours()}:${String(timeV.getUTCMinutes()).padStart(2, '0')}` : String(timeV).trim()}`;
  const iso = DateTime.fromISO(s.replace(' ', 'T'), { zone: tz, setZone: /[zZ]|[+-]\d\d:?\d\d$/.test(s) });
  if ((!fmt || fmt === 'auto' || fmt === 'yyyy-MM-dd') && iso.isValid) return iso;
  const base = fmt && fmt !== 'auto' ? [fmt] : ['MM/dd/yyyy', 'M/d/yyyy'];
  for (const f of base) for (const t of ['', ' H:mm', ' H:mm:ss', ' h:mm a']) {
    const d = DateTime.fromFormat(s, f + t, { zone: tz });
    if (d.isValid) return d;
  }
  const sql = DateTime.fromSQL(s, { zone: tz });
  return sql.isValid ? sql : null;
}

function normalizeRows(raw: Raw[], m: Mapping, origin: string): Omit<PreviewRow, 'status'>[] {
  const tz = m.timeZone ?? 'UTC';
  return raw.map((r) => {
    const errors: string[] = [];
    const get = (k: keyof Mapping['columns']) => (m.columns[k] ? r[m.columns[k]!] : undefined);
    const metricName = String(get('metric') ?? m.metric ?? '').trim();
    if (!metricName) errors.push('missing metric');
    const def = resolveMetric(metricName || 'unknown');
    const rawVal = get('value');
    let value: number | null = null; let valueText: string | null = null;
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') errors.push('missing value');
    else if (def.kind === 'category') valueText = String(rawVal).trim();
    else {
      const n = typeof rawVal === 'number' ? rawVal : Number(String(rawVal).replace(/,/g, '').trim());
      if (!Number.isFinite(n)) errors.push(`value "${rawVal}" is not a number`); else value = n;
    }
    const unit = String(get('unit') ?? '').trim() || m.unit || ('unit' in def ? def.unit ?? null : null);
    if (def.kind === 'quantity' && !unit) errors.push('missing unit');
    const startDt = parseWhen(get('start') ?? get('date'), m.columns.start ? undefined : get('time'), m.dateFormat, tz);
    if (!startDt) errors.push(`unrecognised date "${String(get('start') ?? get('date') ?? '')}"`);
    const endRaw = get('end');
    const endDt = endRaw ? parseWhen(endRaw, undefined, m.dateFormat, tz) : startDt;
    if (endRaw && !endDt) errors.push(`unrecognised end date "${endRaw}"`);
    if (startDt && endDt && endDt < startDt) errors.push('end is before start');
    const start = startDt?.toUTC().toISO() ?? null, end = endDt?.toUTC().toISO() ?? null;
    const sourceName = String(get('source') ?? '').trim() || null;
    const externalId = String(get('sourceId') ?? '').trim() || null;
    const ck = contentKey(def.id, start ?? '1970-01-01', end ?? '1970-01-01', value, unit, sourceName, valueText);
    const dedupeKey = externalId ? `${origin === 'apple_export' ? 'apple' : 'sheet'}:id:${externalId}` : `${origin === 'apple_export' ? 'apple' : 'sheet'}:${ck}`;
    return { row: Number(r.__row), metric: def.id, label: metricLabel(def.id), kind: def.kind, value, unit, valueText, start, end, sourceName, externalId, errors, dedupeKey, contentKey: ck };
  });
}

/** Apple Health `export.xml` (unzipped). Records and workouts are read line by line. */
export function parseAppleExport(xml: string): Raw[] {
  const out: Raw[] = [];
  const attrs = (s: string) => Object.fromEntries([...s.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')]));
  let n = 0;
  for (const line of xml.split(/\r?\n/)) {
    n += 1;
    const rec = /^\s*<Record\s([^>]*?)\/?>/.exec(line);
    const wk = /^\s*<Workout\s([^>]*?)\/?>/.exec(line);
    if (rec) {
      const a = attrs(rec[1]);
      out.push({ __row: n, metric: a.type, value: a.value, unit: a.unit, start: a.startDate, end: a.endDate, source: a.sourceName });
    } else if (wk) {
      const a = attrs(wk[1]);
      out.push({ __row: n, metric: 'HKWorkoutTypeIdentifier', value: a.duration, unit: a.durationUnit ?? 'min', start: a.startDate, end: a.endDate, source: a.sourceName, activity: a.workoutActivityType });
    }
  }
  return out;
}

export async function preview(db: Db, access: Access, input: { profileId: string; filename: string; bytes: Buffer; mapping?: Partial<Mapping> }) {
  assertCan(access, input.profileId, 'measurements', 'edit');
  const tz = input.mapping?.timeZone ?? (await one(db, `SELECT time_zone FROM profiles WHERE id=$1`, [input.profileId]))!.time_zone;
  let origin: 'csv' | 'xlsx' | 'apple_export';
  let headers: string[]; let raw: Raw[];
  if (/\.xml$/i.test(input.filename) || input.bytes.subarray(0, 200).toString().includes('<HealthData')) {
    origin = 'apple_export'; raw = parseAppleExport(input.bytes.toString('utf8')); headers = ['metric', 'value', 'unit', 'start', 'end', 'source'];
    if (!raw.length) throw badRequest('No <Record> or <Workout> entries found. Upload export.xml from the unzipped Apple Health export.');
  } else {
    const t = await readTable(input.filename, input.bytes); origin = t.origin; headers = t.headers; raw = t.rows;
  }
  if (raw.length > 200000) throw badRequest('File has more than 200,000 rows; split it into smaller files');
  const mapping: Mapping = { dateFormat: 'auto', ...input.mapping, timeZone: tz, columns: { ...guessMapping(headers), ...(input.mapping?.columns ?? {}) } };
  if (origin === 'apple_export') mapping.dateFormat = 'auto';
  const norm = normalizeRows(raw, mapping, origin);

  // Duplicate review: against stored data, against HealthKit uploads of the same reading, and within the file.
  // A row is an exact re-import if its identity (dedupe key or source id) or its full content (metric, times,
  // value, unit, source) already exists. Same value at a different time is a different reading.
  const existingRows = await many(db, `SELECT dedupe_key, external_id, content_key, origin FROM measurements WHERE profile_id=$1 AND deleted_at IS NULL
      AND (dedupe_key = ANY($2) OR content_key = ANY($3) OR external_id = ANY($4))`,
    [input.profileId, norm.map((r) => r.dedupeKey), norm.map((r) => r.contentKey), norm.map((r) => r.externalId).filter(Boolean)]);
  const existing = new Set<string>(); const existingExt = new Set<string>(); const existingContent = new Map<string, string>();
  for (const e of existingRows) { existing.add(e.dedupe_key); if (e.external_id) existingExt.add(e.external_id); existingContent.set(e.content_key, e.origin); }
  const seen = new Map<string, number>();
  const rows: PreviewRow[] = norm.map((r) => {
    let status: PreviewRow['status'] = 'ok';
    let duplicateOfRow: number | undefined;
    if (r.errors.length) status = 'error';
    else if (existing.has(r.dedupeKey) || (r.externalId && existingExt.has(r.externalId))) status = 'already_imported';
    else if (existingContent.has(r.contentKey)) status = origin === 'apple_export' && existingContent.get(r.contentKey) === 'healthkit' ? 'overlaps_healthkit' : 'already_imported';
    else if (seen.has(r.dedupeKey)) { status = 'duplicate_in_file'; duplicateOfRow = seen.get(r.dedupeKey); }
    if (!seen.has(r.dedupeKey)) seen.set(r.dedupeKey, r.row);
    return { ...r, status, duplicateOfRow };
  });
  const sha = crypto.createHash('sha256').update(input.bytes).digest('hex');
  const p = await one(db, `INSERT INTO import_previews (household_id, created_by, profile_id, origin, filename, file_sha256, rows) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [access.actor.householdId, access.actor.profileId, input.profileId, origin, input.filename.slice(0, 200), sha, JSON.stringify(rows)]);
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  return {
    previewId: p!.id, origin, headers, mapping, total: rows.length,
    counts: { ok: count('ok'), error: count('error'), already_imported: count('already_imported'), duplicate_in_file: count('duplicate_in_file'), overlaps_healthkit: count('overlaps_healthkit') },
    sample: rows.slice(0, 50), errors: rows.filter((r) => r.status === 'error').slice(0, 200), duplicates: rows.filter((r) => r.status === 'duplicate_in_file').slice(0, 200),
  };
}

/** Commit a preview. `keepDuplicateRows` lists within-file duplicates the user confirmed are genuine separate readings. Idempotent. */
export async function commit(access: Access, previewId: string, opts: { keepDuplicateRows?: number[] } = {}) {
  return tx(async (c) => {
    const p = await one(c, `SELECT * FROM import_previews WHERE id=$1 FOR UPDATE`, [previewId]);
    if (!p || p.household_id !== access.actor.householdId) throw notFound();
    assertCan(access, p.profile_id, 'measurements', 'edit');
    const cs = await openChangeSet(c, { householdId: p.household_id, kind: 'import', trigger: `${p.origin}:${p.filename}`, reason: `Imported ${p.filename}`,
      idempotencyKey: `preview:${previewId}`, createdBy: access.actor.profileId });
    if (cs.existing) return { changeSetId: cs.id, ...(await one(c, `SELECT summary FROM change_sets WHERE id=$1`, [cs.id]))!.summary, replay: true };
    const keep = new Set(opts.keepDuplicateRows ?? []);
    const occurrence = new Map<string, number>();
    let inserted = 0, skipped = 0;
    for (const r of p.rows as PreviewRow[]) {
      const n = (occurrence.get(r.dedupeKey) ?? 0) + 1;
      occurrence.set(r.dedupeKey, n);
      const take = r.status === 'ok' || (r.status === 'duplicate_in_file' && keep.has(r.row));
      if (!take) { skipped += 1; continue; }
      const key = n > 1 ? `${r.dedupeKey}#${n}` : r.dedupeKey; // a confirmed genuine second reading gets its own identity
      const res = await c.query(`INSERT INTO measurements (household_id, profile_id, metric, kind, value, unit, value_text, start_at, end_at, source_name, origin, external_id, dedupe_key, content_key, change_set_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (profile_id, dedupe_key) DO NOTHING`,
        [p.household_id, p.profile_id, r.metric, r.kind, r.value, r.unit, r.valueText, r.start, r.end, r.sourceName, p.origin, r.externalId, key, r.contentKey, cs.id]);
      if (res.rowCount) inserted += 1; else skipped += 1;
    }
    await c.query(`UPDATE import_previews SET committed_change_set=$2 WHERE id=$1`, [previewId, cs.id]);
    const summary = { inserted, skipped, profileId: p.profile_id, filename: p.filename };
    await setSummary(c, cs.id, summary);
    return { changeSetId: cs.id, ...summary, replay: false };
  });
}

/** Undo an import batch. Readings edited after the import are kept and reported. */
export async function undoImport(access: Access, changeSetId: string) {
  return tx(async (c) => {
    const cs = await one(c, `SELECT * FROM change_sets WHERE id=$1 AND household_id=$2 AND kind='import' FOR UPDATE`, [changeSetId, access.actor.householdId]);
    if (!cs) throw notFound();
    const subjects = await many(c, `SELECT DISTINCT profile_id FROM measurements WHERE change_set_id=$1`, [changeSetId]);
    for (const s of subjects) assertCan(access, s.profile_id, 'measurements', 'edit');
    if (cs.status !== 'applied') return { alreadyUndone: true, removed: 0, conflicts: cs.undo_conflicts ?? [] };
    const edited = await many(c, `SELECT id, metric, value, unit, start_at FROM measurements WHERE change_set_id=$1 AND version > 1 AND deleted_at IS NULL`, [changeSetId]);
    const r = await c.query(`UPDATE measurements SET deleted_at=now(), version=version+1 WHERE change_set_id=$1 AND version=1 AND deleted_at IS NULL`, [changeSetId]);
    const conflicts = edited.map((e) => ({ entity: 'measurements', entityId: e.id, reason: 'edited after import; your edit was kept', current: e }));
    await c.query(`UPDATE change_sets SET status=$2, undone_at=now(), undo_conflicts=$3 WHERE id=$1`, [changeSetId, conflicts.length ? 'partially_undone' : 'undone', JSON.stringify(conflicts)]);
    return { alreadyUndone: false, removed: r.rowCount ?? 0, conflicts };
  });
}

export async function editMeasurement(db: Db, access: Access, id: string, patch: { value?: number | null; unit?: string; start?: string }) {
  const m = await one(db, `SELECT profile_id, household_id FROM measurements WHERE id=$1 AND deleted_at IS NULL`, [id]);
  if (!m || m.household_id !== access.actor.householdId) throw notFound();
  assertCan(access, m.profile_id, 'measurements', 'edit');
  await db.query(`UPDATE measurements SET value=COALESCE($2,value), unit=COALESCE($3,unit), start_at=COALESCE($4,start_at), version=version+1 WHERE id=$1`,
    [id, patch.value ?? null, patch.unit ?? null, patch.start ?? null]);
}

export function templateCsv() { return [csvRow([...TEMPLATE_COLUMNS]), ...TEMPLATE_EXAMPLES.map(csvRow)].join('\r\n') + '\r\n'; }
export async function templateXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('measurements');
  ws.addRow([...TEMPLATE_COLUMNS]); TEMPLATE_EXAMPLES.forEach((r) => ws.addRow(r));
  ws.getRow(1).font = { bold: true };
  const help = wb.addWorksheet('help');
  help.addRows([['column', 'meaning'], ['metric', 'HealthKit identifier or a name like weight, steps, glucose'], ['value', 'number (or category text)'], ['unit', 'original unit, kept as entered'],
    ['start', 'YYYY-MM-DD HH:mm (or pick a date format during import)'], ['end', 'optional'], ['source', 'device or app name'], ['source_id', 'optional unique id; makes re-imports exact']]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Export in the template layout so an export can be re-imported (and recognised as an exact re-import). */
export async function exportMeasurements(db: Db, access: Access, profileId: string, format: 'csv' | 'xlsx', q: { metric?: string; from?: string; to?: string }) {
  assertCan(access, profileId, 'measurements', 'view');
  const tz = (await one(db, `SELECT time_zone FROM profiles WHERE id=$1`, [profileId]))!.time_zone;
  const p: unknown[] = [profileId]; let extra = '';
  if (q.metric) { p.push(resolveMetric(q.metric).id); extra += ` AND metric=$${p.length}`; }
  if (q.from) { p.push(q.from); extra += ` AND start_at>=$${p.length}`; }
  if (q.to) { p.push(q.to); extra += ` AND start_at<$${p.length}`; }
  const rows = await many(db, `SELECT metric, value, value_text, unit, start_at, end_at, source_name, external_id FROM measurements WHERE profile_id=$1 AND deleted_at IS NULL ${extra} ORDER BY start_at`, p);
  const fmt = (d: Date) => DateTime.fromJSDate(d, { zone: tz }).toFormat('yyyy-MM-dd HH:mm:ss');
  const data = rows.map((r) => [r.metric, r.value ?? r.value_text, r.unit ?? '', fmt(r.start_at), +r.end_at === +r.start_at ? '' : fmt(r.end_at), r.source_name ?? '', r.external_id ?? '', '']);
  if (format === 'csv') return Buffer.from([csvRow([...TEMPLATE_COLUMNS]), ...data.map(csvRow)].join('\r\n') + '\r\n');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('measurements');
  ws.addRow([...TEMPLATE_COLUMNS]); data.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
