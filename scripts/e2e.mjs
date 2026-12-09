// End-to-end browser journeys against a real server and a throwaway PostgreSQL database.
// Usage: npm run build && npm run e2e   (needs Playwright + Chromium available)
import { spawn, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = process.env.E2E_DATABASE_URL ?? 'postgres://fht:fht@localhost:5432/fht_e2e';
try { await fetch(`${BASE}/api/health`); console.error(`port ${PORT} is already in use; stop the old server first`); process.exit(2); } catch {}
execSync(`psql "${DB}" -qc "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"`, { stdio: 'inherit' });

// E2E_TARGET=vercel runs the same journeys against the Vercel build output (scripts/vercel-sim.mjs) with Supabase Storage faked.
const vercel = process.env.E2E_TARGET === 'vercel';
const server = spawn(vercel ? 'node' : 'npx', vercel ? ['scripts/vercel-sim.mjs'] : ['tsx', 'server/src/index.ts'], {
  env: { ...process.env, DATABASE_URL: DB, PORT: String(PORT), ATTACHMENT_DIR: './data/e2e-attachments', LOG_LEVEL: 'warn', BARCODE_PROVIDER: 'fixture',
    ...(vercel ? { NODE_ENV: 'test', FAKE_SUPABASE: '1' } : {}) },
  stdio: ['ignore', 'inherit', 'inherit'], detached: true,
});
const stop = () => { try { process.kill(-server.pid, 'SIGTERM'); } catch {} };
process.on('exit', stop);
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 250));
}

const results = [];
async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n', e.message); throw e; }
}

// Fake camera showing the fixture product's EAN-13 barcode, for the camera-scanning journey.
execSync('mkdir -p test-results && node scripts/barcode-video.mjs 0000000000017 test-results/barcode.y4m');
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=test-results/barcode.y4m'] });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, permissions: ['camera'] });
  page.on('pageerror', (e) => console.log('pageerror', e.message));

  await step('register household admin', async () => {
    await page.goto(BASE);
    await page.getByRole('button', { name: 'New household' }).click();
    await page.getByLabel('Your name').fill('Alex Rivera');
    await page.getByLabel('Household name').fill('Rivera family');
    await page.getByLabel('Email').fill('alex@rivera.test');
    await page.getByLabel('Password').fill('correct-horse-battery');
    await page.getByRole('button', { name: 'Create household' }).click();
    await page.getByRole('heading', { name: 'Calendar' }).waitFor();
  });

  await step('create managed child profile', async () => {
    await page.getByRole('link', { name: 'People & sharing' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Casey Rivera');
    await page.getByRole('button', { name: 'Add person' }).click();
    await page.getByRole('cell', { name: 'Casey Rivera' }).waitFor();
  });

  await step('schedule doctor visit for the child', async () => {
    await page.getByRole('link', { name: 'Calendar' }).click();
    await page.getByRole('button', { name: 'New event' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Title').fill('Pediatric checkup');
    await dlg.getByLabel('Patient').selectOption({ label: 'Casey Rivera' });
    await dlg.getByLabel('Provider').fill('Dr. Imani Vance');
    await dlg.getByLabel('Specialty').fill('Pediatrics');
    await dlg.getByRole('checkbox', { name: 'Alex Rivera' }).check();
    await dlg.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('heading', { name: /Pediatric checkup/ }).waitFor();
  });

  await step('find it through Person and Type filters', async () => {
    await page.getByRole('link', { name: 'Calendar' }).click();
    await page.getByRole('button', { name: 'Next week' }).waitFor();
    // Tomorrow may fall in next week.
    const findIn = async () => page.locator('.event', { hasText: 'Pediatric checkup' }).count();
    const persons = page.getByLabel('Person filter');
    const types = page.getByLabel('Type filter');
    await persons.getByText('Casey Rivera').click();
    await types.getByText('Appointment').click();
    await page.waitForTimeout(300);
    if (!(await findIn())) { await page.getByRole('button', { name: 'Next week' }).click(); await page.waitForTimeout(300); }
    if ((await findIn()) !== 1) throw new Error('appointment not found with Person=Casey, Type=Appointment');
    await types.getByText('Workout').click();      // any selected type -> still shown
    await types.getByText('Appointment').click();  // now only Workout selected -> hidden
    await page.waitForTimeout(300);
    if ((await findIn()) !== 0) throw new Error('appointment should be hidden by Type=Workout');
    await types.getByText('Appointment').click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: 'test-results/m1-calendar-filtered.png' });
  });

  await step('open the visit, add a question, reload and still see it', async () => {
    await page.locator('.event', { hasText: 'Pediatric checkup' }).click();
    await page.getByRole('heading', { name: /Pediatric checkup/ }).waitFor();
    const form = page.getByRole('form', { name: 'Add to visit' });
    await form.getByLabel('Text').fill('Is the rash related to the new soap?');
    await form.getByRole('button', { name: 'Add' }).click();
    await page.getByText('Is the rash related to the new soap?').waitFor();
    await page.reload();
    await page.getByText('Is the rash related to the new soap?').waitFor();
    await page.screenshot({ path: 'test-results/m1-visit.png' });
  });

  await step('patient history locates the visit', async () => {
    await page.getByRole('link', { name: 'Casey Rivera' }).first().click();
    await page.getByRole('heading', { name: 'Clinical history' }).waitFor();
    await page.getByText('Dr. Imani Vance').waitFor();
  });

  await step('connect simulated Google account, select a calendar, sync now', async () => {
    await page.getByRole('link', { name: 'Integrations' }).click();
    await page.getByRole('button', { name: 'Add simulated account (fixture)' }).click();
    await page.getByText('simulated fixture').waitFor();
    await page.getByLabel('Sync Work (fixture)').click();
    await page.waitForFunction(() => document.querySelector('input[aria-label="Sync Work (fixture)"]')?.checked);
    await page.getByRole('row', { name: /Work \(fixture\)/ }).getByRole('button', { name: 'Sync now' }).click();
    await page.getByText(/Last success: (?!never)/).first().waitFor();
    await page.screenshot({ path: 'test-results/m2-integrations.png' });
  });

  await step('import a CSV of readings for the child, review duplicates, see the trend', async () => {
    await page.getByRole('link', { name: 'Casey Rivera' }).first().click();
    await page.getByRole('heading', { name: 'Health data' }).waitFor();
    const csv = ['metric,value,unit,start,end,source,source_id,note',
      'weight,52.1,lb,2027-01-03 07:30,,Scale,,', 'weight,52.4,lb,2027-01-04 07:30,,Scale,,', 'weight,52.4,lb,2027-01-04 07:30,,Scale,,',
      'weight,52.0,lb,2027-01-05 07:30,,Scale,,', 'weight,,lb,2027-01-06 07:30,,Scale,,'].join('\n');
    await page.getByLabel('Import file').setInputFiles({ name: 'casey-weights.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.getByText('need review').waitFor();
    await page.getByText(/Row 6: missing value/).waitFor();
    await page.getByRole('button', { name: /^Import 3 reading/ }).click();
    await page.getByText(/Imported 3 reading/).waitFor();
    await page.getByRole('button', { name: /Weight · lb · Scale \(3\)/ }).click();
    await page.getByRole('img', { name: /Weight — Scale trend/ }).hover();
    await page.screenshot({ path: 'test-results/m3-health.png', fullPage: true });
  });

  await step('create foods and a recipe, plan it for two people with different portions, build the grocery list', async () => {
    await page.getByRole('link', { name: 'Food & meals' }).click();
    for (const [name, unit, kcal] of [['Corn tortilla', 'tortilla', '57'], ['Bean filling', 'cup', '220']]) {
      await page.getByRole('button', { name: 'New food' }).click();
      const form = page.locator('form', { hasText: 'New food' });
      await form.getByLabel('Name', { exact: true }).fill(name);
      await form.getByLabel('Serving unit').fill(unit);
      await form.getByLabel('kcal').fill(kcal);
      await form.getByRole('button', { name: 'Save food' }).click();
      await page.getByText(name, { exact: true }).waitFor();
    }
    await page.getByLabel('Recipe name').fill('Bean tacos');
    await page.getByLabel('Yield').fill('4');
    await page.locator('li', { hasText: 'Corn tortilla' }).getByRole('button', { name: '+ recipe' }).click();
    await page.locator('li', { hasText: 'Bean filling' }).getByRole('button', { name: '+ recipe' }).click();
    await page.getByLabel('Quantity 0').fill('8');
    await page.getByLabel('Quantity 1').fill('2');
    await page.getByRole('button', { name: 'Save recipe' }).click();
    await page.getByLabel('Recipe', { exact: true }).selectOption({ label: 'Bean tacos' });
    const who = page.locator('fieldset', { hasText: 'Who eats' });
    await who.getByRole('checkbox', { name: /Alex Rivera/ }).check();
    await who.getByRole('checkbox', { name: /Casey Rivera/ }).check();
    await page.getByLabel('Alex Rivera servings').fill('2');
    await page.getByRole('button', { name: 'Add to calendar' }).click();
    const planned = page.getByRole('region', { name: 'Planned meal' });
    await planned.waitFor();
    // Change Casey's portion on this occurrence.
    await planned.getByLabel('Portion Casey Rivera').fill('0.5');
    await planned.getByLabel('Portion Casey Rivera').blur();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: 'Build list' }).click();
    const list = page.getByRole('list', { name: 'Grocery list' });
    await list.getByText('Corn tortilla: 5 tortilla').waitFor();   // (2 + 0.5) servings x 2 tortillas
    await list.getByText('Bean filling: 1.25 cup').waitFor();
    await page.screenshot({ path: 'test-results/m4-food.png', fullPage: true });
  });

  await step('scan a product barcode with the camera and get its nutrition', async () => {
    await page.getByRole('button', { name: 'Scan with camera' }).click();
    await page.getByLabel('Camera preview').waitFor();
    await page.getByText('Crunchy Apple Chips (fixture)').first().waitFor({ timeout: 20000 });
    if (await page.getByLabel('Barcode').inputValue() !== '000000000017') throw new Error('scanned number not filled in');
    if (await page.getByLabel('Camera preview').count()) throw new Error('camera still open after a scan');
    await page.screenshot({ path: 'test-results/food-scan.png', fullPage: true });
  });

  await step('add a primary goal, generate a week of workouts, see the change with its reason, undo it', async () => {
    const me = await page.evaluate(() => fetch('/api/me').then((r) => r.json()));
    await page.goto(`${BASE}/#/profile/${me.profileId}`);
    const goal = page.getByRole('form', { name: 'New goal' });
    await goal.getByLabel('Goal', { exact: true }).fill('Walk 10k steps');
    await goal.getByRole('checkbox', { name: 'Primary goal' }).click();
    await goal.getByRole('button', { name: 'Add goal' }).click();
    await page.getByText('primary', { exact: true }).waitFor();
    const nextMonday = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); return d.toLocaleDateString('en-CA'); });
    const plan = page.getByRole('region', { name: 'Planner' });
    await plan.getByLabel('Week of').fill(nextMonday);
    await plan.getByRole('button', { name: 'Generate week' }).click();
    await plan.getByRole('status').getByText(/Planned 3 session/).waitFor();
    await plan.getByText(/Weekly plan for “Walk 10k steps”/).waitFor();
    await plan.getByRole('button', { name: 'Undo' }).click();
    await plan.getByRole('status').getByText(/Undone/).waitFor();
    await page.screenshot({ path: 'test-results/m5-planner.png', fullPage: true });
  });

  await step('visit flow: confirm a prescription, attach a result to it later, book a follow-up, find the original from history', async () => {
    const profiles = await page.evaluate(() => fetch('/api/profiles').then((r) => r.json()));
    const casey = profiles.find((p) => p.displayName === 'Casey Rivera');
    await page.goto(`${BASE}/#/profile/${casey.id}`);
    await page.getByRole('heading', { name: 'Clinical history' }).waitFor();
    await page.locator('table').first().getByRole('link').first().click();
    await page.getByRole('heading', { name: /Pediatric checkup/ }).waitFor();
    const form = page.getByRole('form', { name: 'Add to visit' });
    await form.getByLabel('Kind').selectOption({ label: 'Prescription' });
    await form.getByLabel('Text').fill('Cetirizine 5 mg nightly');
    await form.getByRole('button', { name: 'Add' }).click();
    await page.getByText('Cetirizine 5 mg nightly').first().waitFor();
    await page.getByRole('button', { name: 'Review & apply to medication list' }).click();
    const confirmForm = page.getByRole('form', { name: 'Confirm prescription' });
    await confirmForm.getByLabel('Name').fill('Cetirizine');
    await confirmForm.getByLabel('Dose').fill('1 tablet');
    await confirmForm.getByLabel(/Times/).fill('20:00');
    await confirmForm.getByRole('button', { name: 'Confirm and apply' }).click();
    await page.getByText('· applied').waitFor();
    // The result arrives later and is attached to its result item.
    await form.getByLabel('Kind').selectOption({ label: 'Result' });
    await form.getByLabel('Text').fill('Skin swab: negative');
    await form.getByRole('button', { name: 'Add' }).click();
    await page.getByText('Skin swab: negative').waitFor();
    await page.getByLabel('Attach to').selectOption({ label: 'result: Skin swab: negative' });
    await page.locator('input[type=file]').setInputFiles({ name: 'swab-result.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fictional swab result') });
    await page.locator('li', { hasText: 'Skin swab: negative' }).getByRole('link', { name: 'swab-result.pdf' }).waitFor();
    await page.getByRole('button', { name: 'Schedule follow-up' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await page.getByText('Follow-up of').waitFor();
    await page.getByRole('link', { name: /visit on/ }).click();
    await page.getByText('Cetirizine 5 mg nightly').first().waitFor();
    await page.goto(`${BASE}/#/profile/${casey.id}`);
    await page.getByRole('region', { name: 'Medications' }).getByText('Cetirizine').waitFor();
    await page.getByText('(follow-up)').waitFor();
    await page.screenshot({ path: 'test-results/m6-visit-flow.png', fullPage: true });
  });
} finally {
  await browser.close();
  stop();
}
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} e2e steps passed`);
process.exit(failed ? 1 : 0);
