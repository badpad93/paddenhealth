// Milestone 3 — HealthKit ingestion (simulated iPhone client over the real API) and spreadsheet imports.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { freshApp, resetDb, seedHouseholds, Client } from './helpers';
import { closePool, getPool } from '../src/db';

let app: FastifyInstance;
let h: Awaited<ReturnType<typeof seedHouseholds>>;

beforeEach(async () => { app ??= await freshApp(); await resetDb(); h = await seedHouseholds(app); });
afterAll(async () => { await app?.close(); await closePool(); });

/** SIMULATED iPhone: signs in for a bearer token, exactly like the Swift client. */
async function phone(email: string) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'correct-horse-battery', client: 'ios' } });
  const token = r.json().token;
  const call = async (method: string, url: string, payload?: unknown) => {
    const res = await app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as any } : {}) });
    return { status: res.statusCode, json: (() => { try { return res.json(); } catch { return null; } })() };
  };
  return { call };
}

const hr = (uuid: string, minute: number, bpm: number) => ({
  uuid, type: 'HKQuantityTypeIdentifierHeartRate', value: bpm, unit: 'count/min',
  start: `2027-02-01T14:${String(minute).padStart(2, '0')}:00Z`, end: `2027-02-01T14:${String(minute).padStart(2, '0')}:00Z`, sourceName: 'Blake’s Apple Watch',
});

async function upload(path: string, filename: string, content: Buffer, fields: Record<string, string>, client: Client) {
  const boundary = '----fht' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), content, Buffer.from(`\r\n--${boundary}--\r\n`));
  const res = await app.inject({ method: 'POST', url: path, headers: { cookie: client.cookie, 'x-fht-csrf': '1', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
  if (res.statusCode >= 300) throw new Error(`${res.statusCode} ${res.body}`);
  return res.json();
}

describe('milestone 3: HealthKit ingestion (simulated device)', () => {
  it('requires acknowledging admin visibility and binds the connection to the owner profile', async () => {
    const p = await phone('blake@rivera.test');
    const notice = await p.call('GET', '/api/devices/visibility-notice');
    expect(notice.json.text).toMatch(/Alex Rivera, the household admin, can see all health data/);
    expect((await p.call('POST', '/api/devices', { deviceName: 'Blake iPhone', adminVisibilityAcknowledged: false })).status).toBe(400);
    const dev = (await p.call('POST', '/api/devices', { deviceName: 'Blake iPhone', adminVisibilityAcknowledged: true, simulated: true })).json;
    expect(dev.owner_profile_id).toBe(h.ids.blake);
    // Uploads land on Blake even if the batch tries to smuggle another person.
    const r = await p.call('POST', `/api/devices/${dev.id}/batches`, { batchId: 'batch-0001', typeIdentifier: 'HKQuantityTypeIdentifierHeartRate', anchor: 'a1', samples: [hr('u1', 1, 72)], profileId: h.ids.casey });
    expect(r.status).toBe(200);
    const owner = await getPool().query(`SELECT profile_id FROM measurements`);
    expect(owner.rows.map((x) => x.profile_id)).toEqual([h.ids.blake]);
    // Another person's phone cannot write to Blake's device connection.
    const alexPhone = await phone('alex@rivera.test');
    expect((await alexPhone.call('POST', `/api/devices/${dev.id}/batches`, { batchId: 'batch-xx-01', typeIdentifier: 'HKQuantityTypeIdentifierHeartRate', anchor: 'z', samples: [] })).status).toBe(404);
    // Visibility: admin sees Blake's data, Morgan does not, Blake does not see Casey's.
    expect(await h.alex.ok(h.alex.get(`/api/measurements?profileId=${h.ids.blake}`))).toHaveLength(1);
    expect((await h.morgan.get(`/api/measurements?profileId=${h.ids.blake}`)).status).toBe(404);
    expect((await h.blake.get(`/api/measurements?profileId=${h.ids.casey}`)).status).toBe(404);
  });

  it('disconnect mid-import then replay of the same batch yields one set of records, the right owner, and accurate status', async () => {
    const p = await phone('blake@rivera.test');
    const dev = (await p.call('POST', '/api/devices', { deviceName: 'Blake iPhone', adminVisibilityAcknowledged: true, simulated: true })).json;
    const batch = { batchId: 'batch-1000', typeIdentifier: 'HKQuantityTypeIdentifierHeartRate', anchor: 'anchor-1', samples: [hr('u1', 1, 70), hr('u2', 2, 71), hr('u3', 3, 70)], pendingUploads: 2 };

    // 1) The connection drops before the server commits: a corrupt sample aborts the whole batch atomically.
    const broken = { ...batch, samples: [...batch.samples, { ...hr('u4', 4, 0), start: 'not-a-date' }] };
    expect((await p.call('POST', `/api/devices/${dev.id}/batches`, broken)).status).toBe(400);
    expect((await getPool().query(`SELECT count(*)::int n FROM measurements`)).rows[0].n).toBe(0);
    expect((await getPool().query(`SELECT count(*)::int n FROM healthkit_checkpoints WHERE anchor IS NOT NULL`)).rows[0].n).toBe(0);

    // 2) Server commits but the phone never sees the response; it replays the same batch id.
    const first = await p.call('POST', `/api/devices/${dev.id}/batches`, batch);
    expect(first.json).toMatchObject({ inserted: 3, duplicates: 0, anchor: 'anchor-1', replay: false });
    const replay = await p.call('POST', `/api/devices/${dev.id}/batches`, batch);
    expect(replay.json).toMatchObject({ inserted: 3, anchor: 'anchor-1', replay: true });

    // 3) The phone lost its anchor and re-reads the same samples under a new batch id: duplicates, no new rows.
    const reread = await p.call('POST', `/api/devices/${dev.id}/batches`, { ...batch, batchId: 'batch-1001', anchor: 'anchor-2', pendingUploads: 0 });
    expect(reread.json).toMatchObject({ inserted: 0, duplicates: 3 });

    // Two genuine readings with the same value (70 bpm at different times) are both kept.
    const rows = await h.alex.ok(h.alex.get(`/api/measurements?profileId=${h.ids.blake}&metric=heart rate`));
    expect(rows.map((r: any) => r.value).sort()).toEqual([70, 70, 71]);

    // A deletion in HealthKit removes the reading.
    await p.call('POST', `/api/devices/${dev.id}/batches`, { batchId: 'batch-1002', typeIdentifier: 'HKQuantityTypeIdentifierHeartRate', anchor: 'anchor-3', samples: [], deletedUuids: ['u2'] });
    expect(await h.alex.ok(h.alex.get(`/api/measurements?profileId=${h.ids.blake}`))).toHaveLength(2);

    // Status: last checked, latest measurement, pending uploads, errors are reported separately; "No data received" for empty types.
    await p.call('POST', `/api/devices/${dev.id}/status`, { types: [{ typeIdentifier: 'HKQuantityTypeIdentifierBloodGlucose', pendingUploads: 0 }, { typeIdentifier: 'HKCategoryTypeIdentifierSleepAnalysis', error: 'Authorization denied' }] });
    const [d] = await h.alex.ok(h.alex.get(`/api/devices?profileId=${h.ids.blake}`));
    const byType = Object.fromEntries(d.types.map((t: any) => [t.typeIdentifier, t]));
    expect(byType.HKQuantityTypeIdentifierHeartRate).toMatchObject({ latestMeasurement: '2027-02-01T14:03:00.000Z', pendingUploads: 0, error: null, state: 'ok', verification: 'simulated' });
    expect(byType.HKQuantityTypeIdentifierHeartRate.lastChecked).toBeTruthy();
    expect(byType.HKQuantityTypeIdentifierBloodGlucose.state).toBe('No data received');
    expect(byType.HKCategoryTypeIdentifierSleepAnalysis).toMatchObject({ state: 'error', error: 'Authorization denied' });
    expect((await getPool().query(`SELECT anchor FROM healthkit_checkpoints WHERE type_identifier='HKQuantityTypeIdentifierHeartRate'`)).rows[0].anchor).toBe('anchor-3');
  });
});

describe('milestone 3: spreadsheet and Apple Health export imports', () => {
  const csv = (rows: string[]) => Buffer.from(['metric,value,unit,start,end,source,source_id,note', ...rows].join('\n'));

  it('previews with row-level errors and duplicate review, commits once, detects exact re-import, and undoes the batch', async () => {
    const file = csv([
      'weight,152.4,lb,2027-01-05 07:30,,Scale,,',
      'weight,152.4,lb,2027-01-06 07:30,,Scale,,',     // same value, different day: genuine
      'weight,152.4,lb,2027-01-06 07:30,,Scale,,',     // identical row in file: needs review
      'weight,,lb,2027-01-07 07:30,,Scale,,',          // missing value
      'weight,151.0,lb,07/32/2027,,Scale,,',           // bad date
      'glucose,96,mg/dL,2027-01-05 08:10,,Meter,m-1,',
    ]);
    const pv = await upload('/api/imports/preview', 'weights.csv', file, { profileId: h.ids.casey }, h.alex);
    expect(pv.counts).toEqual({ ok: 3, error: 2, already_imported: 0, duplicate_in_file: 1, overlaps_healthkit: 0 });
    expect(pv.errors.map((e: any) => [e.row, e.errors[0]])).toEqual([[5, 'missing value'], [6, 'unrecognised date "07/32/2027"']]);
    expect(pv.duplicates[0]).toMatchObject({ row: 4, duplicateOfRow: 3 });

    // The user confirms row 4 is a genuine second reading.
    const c1 = await h.alex.ok(h.alex.post(`/api/imports/${pv.previewId}/commit`, { keepDuplicateRows: [4] }));
    expect(c1).toMatchObject({ inserted: 4, replay: false });
    expect(await h.alex.ok(h.alex.post(`/api/imports/${pv.previewId}/commit`, { keepDuplicateRows: [4] }))).toMatchObject({ inserted: 4, replay: true });

    // Exact re-import of the same file is recognised and inserts nothing.
    const pv2 = await upload('/api/imports/preview', 'weights.csv', file, { profileId: h.ids.casey }, h.alex);
    expect(pv2.counts).toMatchObject({ ok: 0, already_imported: 4, error: 2 });
    expect((await h.alex.ok(h.alex.post(`/api/imports/${pv2.previewId}/commit`, {}))).inserted).toBe(0);

    // Trend by unit and source.
    const trend = await h.alex.ok(h.alex.get(`/api/measurements/trend?profileId=${h.ids.casey}&metric=weight&unit=lb&source=Scale`));
    expect(trend.map((t: any) => [t.day, t.n])).toEqual([['2027-01-05', 1], ['2027-01-06', 2]]);

    // Edit one reading, then undo the batch: the edit is preserved and reported.
    const list = await h.alex.ok(h.alex.get(`/api/measurements?profileId=${h.ids.casey}&metric=glucose`));
    await h.alex.ok(h.alex.patch(`/api/measurements/${list[0].id}`, { value: 98 }));
    const undo = await h.alex.ok(h.alex.post(`/api/imports/${c1.changeSetId}/undo`));
    expect(undo.removed).toBe(3);
    expect(undo.conflicts).toHaveLength(1);
    const left = await h.alex.ok(h.alex.get(`/api/measurements?profileId=${h.ids.casey}`));
    expect(left.map((m: any) => m.value)).toEqual([98]);
    // Members without measurement edit access cannot import for Casey.
    expect((await app.inject({ method: 'POST', url: '/api/imports/preview', headers: { cookie: h.blake.cookie, 'x-fht-csrf': '1', 'content-type': 'multipart/form-data; boundary=x' }, payload: `--x\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${h.ids.casey}\r\n--x\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\n${file}\r\n--x--\r\n` })).statusCode).toBe(404);
  });

  it('XLSX template imports with unit/date mapping; an export re-imports as an exact duplicate', async () => {
    const tpl = await app.inject({ method: 'GET', url: '/api/imports/template.xlsx', headers: { cookie: h.alex.cookie } });
    const pv = await upload('/api/imports/preview', 'template.xlsx', tpl.rawPayload, { profileId: h.ids.alex }, h.alex);
    expect(pv.counts.ok).toBe(2);
    await h.alex.ok(h.alex.post(`/api/imports/${pv.previewId}/commit`, {}));

    // A custom sheet with day-first dates, separate date/time columns and a fixed unit.
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('bp');
    ws.addRow(['Day', 'Time', 'Reading']); ws.addRow(['03/02/2027', '7:15', 118]); ws.addRow(['04/02/2027', '7:20', 121]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const mapping = JSON.stringify({ columns: { date: 'Day', time: 'Time', value: 'Reading' }, metric: 'systolic', unit: 'mmHg', dateFormat: 'dd/MM/yyyy' });
    const pv2 = await upload('/api/imports/preview', 'bp.xlsx', buf, { profileId: h.ids.alex, mapping }, h.alex);
    expect(pv2.counts.ok).toBe(2);
    expect(pv2.sample[0]).toMatchObject({ metric: 'HKQuantityTypeIdentifierBloodPressureSystolic', value: 118, unit: 'mmHg', start: '2027-02-03T13:15:00.000Z' });
    await h.alex.ok(h.alex.post(`/api/imports/${pv2.previewId}/commit`, {}));

    const exp = await app.inject({ method: 'GET', url: `/api/measurements/export?profileId=${h.ids.alex}&format=xlsx`, headers: { cookie: h.alex.cookie } });
    expect(exp.statusCode).toBe(200);
    const pv3 = await upload('/api/imports/preview', 'export.xlsx', exp.rawPayload, { profileId: h.ids.alex }, h.alex);
    expect(pv3.counts).toMatchObject({ ok: 0, already_imported: 4 });
    // Export is permission-filtered.
    expect((await h.morgan.get(`/api/measurements/export?profileId=${h.ids.alex}`)).status).toBe(404);
  });

  it('Apple Health export.xml import flags readings already received from HealthKit', async () => {
    const p = await phone('alex@rivera.test');
    const dev = (await p.call('POST', '/api/devices', { deviceName: 'Alex iPhone', adminVisibilityAcknowledged: true, simulated: true })).json;
    await p.call('POST', `/api/devices/${dev.id}/batches`, { batchId: 'b-apple-1', typeIdentifier: 'HKQuantityTypeIdentifierStepCount', anchor: 'x',
      samples: [{ uuid: 'S1', type: 'HKQuantityTypeIdentifierStepCount', value: 1200, unit: 'count', start: '2027-01-10T13:00:00Z', end: '2027-01-10T14:00:00Z', sourceName: 'Alex iPhone' }] });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<HealthData locale="en_US">
 <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Alex iPhone" unit="count" creationDate="2027-01-10 09:01:00 -0500" startDate="2027-01-10 08:00:00 -0500" endDate="2027-01-10 09:00:00 -0500" value="1200"/>
 <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Alex iPhone" unit="count" creationDate="2027-01-10 10:01:00 -0500" startDate="2027-01-10 09:00:00 -0500" endDate="2027-01-10 10:00:00 -0500" value="800"/>
 <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Alex Watch" value="HKCategoryValueSleepAnalysisAsleepCore" startDate="2027-01-10 01:00:00 -0500" endDate="2027-01-10 03:00:00 -0500"/>
 <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="31.5" durationUnit="min" sourceName="Alex Watch" startDate="2027-01-10 18:00:00 -0500" endDate="2027-01-10 18:31:30 -0500"/>
</HealthData>`;
    const pv = await upload('/api/imports/preview', 'export.xml', Buffer.from(xml), { profileId: h.ids.alex }, h.alex);
    expect(pv.origin).toBe('apple_export');
    expect(pv.counts).toMatchObject({ ok: 3, overlaps_healthkit: 1, error: 0 });
    const c = await h.alex.ok(h.alex.post(`/api/imports/${pv.previewId}/commit`, {}));
    expect(c.inserted).toBe(3);
    const summary = await h.alex.ok(h.alex.get(`/api/measurements/summary?profileId=${h.ids.alex}`));
    expect(summary.find((s: any) => s.metric === 'HKCategoryTypeIdentifierSleepAnalysis')).toBeTruthy();
    expect(summary.filter((s: any) => s.metric === 'HKQuantityTypeIdentifierStepCount').reduce((a: number, s: any) => a + s.n, 0)).toBe(2);
  });
});
