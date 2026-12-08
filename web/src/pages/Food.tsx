import React, { useEffect, useState } from 'react';
import { get, patch, post } from '../api';
import { ErrorNote, useApp } from '../App';
import { BarcodeScanner, cameraAvailable } from '../BarcodeScanner';

const NUTR: [string, string][] = [['energy_kcal', 'kcal'], ['protein_g', 'Protein g'], ['carbs_g', 'Carbs g'], ['fat_g', 'Fat g'], ['fiber_g', 'Fiber g'], ['sodium_mg', 'Sodium mg']];
const pad = (n: number) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const showTotal = (t?: { value: number | null; partial: boolean }) => (!t || t.value === null ? 'unknown' : `${t.value}${t.partial ? '+ (some unknown)' : ''}`);

function FoodEditor({ barcode, onSaved }: { barcode?: string; onSaved: (f: any) => void }) {
  const [f, setF] = useState<any>({ name: '', servingSize: 1, servingUnit: 'serving', servingGrams: '', nutrients: {}, allergens: '' });
  const [err, setErr] = useState<unknown>(null);
  return (
    <form className="card" onSubmit={async (e) => {
      e.preventDefault();
      const body = { name: f.name, servingSize: Number(f.servingSize), servingUnit: f.servingUnit, servingGrams: f.servingGrams ? Number(f.servingGrams) : null,
        nutrients: Object.fromEntries(NUTR.map(([k]) => [k, f.nutrients[k] === undefined || f.nutrients[k] === '' ? null : Number(f.nutrients[k])])),
        allergens: f.allergens.split(',').map((s: string) => s.trim()).filter(Boolean) };
      try { onSaved(barcode ? await post(`/api/barcodes/${barcode}/label`, body) : await post('/api/foods', body)); } catch (er) { setErr(er); }
    }}>
      <h3>{barcode ? `Enter label for ${barcode}` : 'New food'}</h3>
      <div className="grid2">
        <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></label>
        <label>Allergens (comma separated)<input value={f.allergens} onChange={(e) => setF({ ...f, allergens: e.target.value })} /></label>
        <label>Serving size<input value={f.servingSize} onChange={(e) => setF({ ...f, servingSize: e.target.value })} inputMode="decimal" /></label>
        <label>Serving unit<input value={f.servingUnit} onChange={(e) => setF({ ...f, servingUnit: e.target.value })} /></label>
        <label>Serving weight (g, optional)<input value={f.servingGrams} onChange={(e) => setF({ ...f, servingGrams: e.target.value })} inputMode="decimal" /></label>
      </div>
      <p className="small muted">Leave a nutrient blank if the label does not list it; it is stored as unknown, not zero.</p>
      <div className="row wrap">{NUTR.map(([k, l]) => <label key={k}>{l}<input size={6} aria-label={l} value={f.nutrients[k] ?? ''} onChange={(e) => setF({ ...f, nutrients: { ...f.nutrients, [k]: e.target.value } })} inputMode="decimal" /></label>)}</div>
      <ErrorNote error={err} />
      <button className="primary" type="submit">Save food</button>
    </form>
  );
}

export function FoodPage() {
  const { profiles, nameOf } = useApp();
  const eaters = profiles.filter((p) => p.access.nutrition === 'edit');
  const [q, setQ] = useState('');
  const [foods, setFoods] = useState<any[]>([]);
  const [recipes, setRecipes] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [scan, setScan] = useState('');
  const [scanResult, setScanResult] = useState<any>(null);
  const [camera, setCamera] = useState(false);
  const [newFood, setNewFood] = useState(false);
  const [recipe, setRecipe] = useState<{ name: string; yieldServings: number; ingredients: { foodId: string; quantity: number; unit: string }[] }>({ name: '', yieldServings: 4, ingredients: [] });
  const [plan, setPlan] = useState<any>({ kind: 'recipe', recipeId: '', foodId: '', date: today(), time: '18:30', title: '', people: {} as Record<string, number> });
  const [planResult, setPlanResult] = useState<any>(null);
  const [planDetail, setPlanDetail] = useState<any>(null);
  const [grocery, setGrocery] = useState<any[] | null>(null);
  const [intakePerson, setIntakePerson] = useState('');
  const [intake, setIntake] = useState<any>(null);

  const loadFoods = () => get(`/api/foods?q=${encodeURIComponent(q)}`).then(setFoods, setErr);
  useEffect(() => { loadFoods(); }, [q]);
  useEffect(() => { get('/api/recipes').then(setRecipes, setErr); }, []);
  const weekRange = () => { const s = new Date(plan.date + 'T00:00:00'); s.setDate(s.getDate() - ((s.getDay() + 6) % 7)); const e = new Date(s); e.setDate(e.getDate() + 7); return { from: s.toISOString(), to: e.toISOString() }; };
  const run = async (fn: () => Promise<void>) => { try { setErr(null); await fn(); } catch (e) { setErr(e); } };
  const lookUp = (code: string) => run(async () => { setScanResult(null); setScanResult(await get(`/api/barcodes/${encodeURIComponent(code.trim())}`)); loadFoods(); });
  const openPlan = (id: string) => run(async () => setPlanDetail(await get(`/api/meal-plans/${id}`)));

  return (
    <div>
      <header className="page-head"><h1>Food & meals</h1></header>
      <ErrorNote error={err} />
      <div className="cols">
        <div>
          <section className="card">
            <h3>Plan a meal</h3>
            <div className="row wrap">
              <label>What<select value={plan.kind} onChange={(e) => setPlan({ ...plan, kind: e.target.value })}><option value="recipe">Recipe</option><option value="food">Single food (à la carte)</option></select></label>
              {plan.kind === 'recipe'
                ? <label>Recipe<select aria-label="Recipe" value={plan.recipeId} onChange={(e) => setPlan({ ...plan, recipeId: e.target.value })}><option value="">Choose…</option>{recipes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
                : <label>Food<select aria-label="Food" value={plan.foodId} onChange={(e) => setPlan({ ...plan, foodId: e.target.value })}><option value="">Choose…</option>{foods.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>}
              <label>Title<input value={plan.title} onChange={(e) => setPlan({ ...plan, title: e.target.value })} placeholder="optional" /></label>
              <label>Date<input type="date" value={plan.date} onChange={(e) => setPlan({ ...plan, date: e.target.value })} /></label>
              <label>Time<input type="time" value={plan.time} onChange={(e) => setPlan({ ...plan, time: e.target.value })} /></label>
            </div>
            <fieldset><legend>Who eats, and how many servings each</legend>
              {eaters.map((p) => (
                <label key={p.id} className="chip">
                  <input type="checkbox" checked={p.id in plan.people} onChange={() => { const people = { ...plan.people }; if (p.id in people) delete people[p.id]; else people[p.id] = 1; setPlan({ ...plan, people }); }} />
                  {p.displayName}
                  {p.id in plan.people && <input aria-label={`${p.displayName} servings`} size={3} value={plan.people[p.id]} onChange={(e) => setPlan({ ...plan, people: { ...plan.people, [p.id]: e.target.value } })} />}
                </label>
              ))}
            </fieldset>
            <button className="primary" onClick={() => run(async () => {
              const start = new Date(`${plan.date}T${plan.time}`);
              const body: any = { start: start.toISOString(), end: new Date(+start + 45 * 60000).toISOString(), title: plan.title || undefined,
                people: Object.entries(plan.people).map(([profileId, m]) => ({ profileId, multiplier: Number(m) })) };
              if (plan.kind === 'recipe') body.recipeId = plan.recipeId; else body.items = [{ foodId: plan.foodId, servings: 1 }];
              const r = await post('/api/meal-plans', body);
              setPlanResult(r); await openPlan(r.eventId);
            })}>Add to calendar</button>
            {planResult?.warnings?.length > 0 && <div className="warn">{planResult.warnings.map((w: any, i: number) => <div key={i}>{nameOf(w.profile_id)}: {w.kind === 'allergy' ? 'allergy' : 'avoids'} “{w.term}” — {w.food}</div>)}</div>}
          </section>

          {planDetail && (
            <section className="card" aria-label="Planned meal">
              <h3>{planDetail.event.title} <span className="muted small">{new Date(planDetail.event.start_at).toLocaleString()}</span></h3>
              <table className="table small">
                <thead><tr><th>Person</th><th>Servings</th><th>Changes</th>{NUTR.slice(0, 4).map(([, l]) => <th key={l}>{l}</th>)}</tr></thead>
                <tbody>{planDetail.people.map((p: any) => (
                  <tr key={p.profile_id}>
                    <td>{nameOf(p.profile_id)}</td>
                    <td><input aria-label={`Portion ${nameOf(p.profile_id)}`} size={3} defaultValue={p.multiplier} onBlur={(e) => run(async () => { await patch(`/api/meal-plans/${planDetail.event.id}/portions/${p.profile_id}`, { multiplier: Number(e.target.value) }); await openPlan(planDetail.event.id); })} /></td>
                    <td>{p.overrides.length ? p.overrides.map((o: any) => `${o.action} ${foods.find((f) => f.id === o.foodId)?.name ?? 'item'}`).join(', ') : '—'}</td>
                    {NUTR.slice(0, 4).map(([k]) => <td key={k}>{showTotal(p.nutrients[k])}</td>)}
                  </tr>))}</tbody>
              </table>
              <button onClick={() => run(async () => { await post(`/api/meal-plans/${planDetail.event.id}/log`, {}); })}>Log as eaten</button>
            </section>
          )}

          <section className="card">
            <h3>Grocery list (week of {plan.date})</h3>
            <button onClick={() => run(async () => { const r = weekRange(); setGrocery(await get(`/api/grocery?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`)); })}>Build list</button>
            {grocery && <ul className="items" aria-label="Grocery list">{grocery.map((g) => <li key={g.foodId}>{g.name}: {g.quantity} {g.unit}{g.grams ? ` (${g.grams} g)` : ''}</li>)}{!grocery.length && <li className="muted">Nothing planned.</li>}</ul>}
          </section>

          <section className="card">
            <h3>Intake</h3>
            <div className="row">
              <select aria-label="Intake person" value={intakePerson} onChange={(e) => setIntakePerson(e.target.value)}><option value="">Choose person…</option>{profiles.filter((p) => p.access.nutrition).map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}</select>
              <button disabled={!intakePerson} onClick={() => run(async () => { const r = weekRange(); setIntake(await get(`/api/intake?profileId=${intakePerson}&from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`)); })}>Show week</button>
            </div>
            {intake && <>
              <p className="small">{NUTR.map(([k, l]) => `${l}: ${showTotal(intake.totals[k])}`).join(' · ')}</p>
              <ul className="items small">{intake.entries.map((e: any) => <li key={e.id}>{new Date(e.eaten_at).toLocaleString()} — {e.label} ({Math.round(e.servings * 100) / 100} serv.)</li>)}</ul>
            </>}
          </section>
        </div>

        <div>
          <section className="card">
            <h3>Scan or type a barcode</h3>
            <form className="row wrap" onSubmit={(e) => { e.preventDefault(); lookUp(scan); }}>
              <input aria-label="Barcode" value={scan} onChange={(e) => setScan(e.target.value)} placeholder="UPC / EAN" inputMode="numeric" />
              <button type="submit">Look up</button>
              {cameraAvailable() && !camera && <button type="button" onClick={() => { setScanResult(null); setCamera(true); }}>Scan with camera</button>}
            </form>
            {camera && <BarcodeScanner onClose={() => setCamera(false)} onDetected={(code) => { setCamera(false); setScan(code); lookUp(code); }} />}
            {scanResult?.status === 'unknown' && <FoodEditor barcode={scan.trim()} onSaved={() => { setScanResult(null); loadFoods(); }} />}
            {scanResult?.food && <p className="small">{scanResult.food.name} {scanResult.cached ? '(from household cache)' : ''} {scanResult.status === 'corrected' ? '· household correction' : ''}</p>}
          </section>
          <section className="card">
            <h3>Foods</h3>
            <div className="row"><input aria-label="Search foods" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} /><button onClick={() => setNewFood(!newFood)}>New food</button>
              <a className="small" href="/api/foods/template.csv">CSV template</a></div>
            {newFood && <FoodEditor onSaved={() => { setNewFood(false); loadFoods(); }} />}
            <ul className="items small">{foods.map((f) => (
              <li key={f.id}><span>{f.name}</span> <span className="muted">{f.serving_size} {f.serving_unit}{f.serving_grams ? ` (${f.serving_grams} g)` : ''} · {f.nutrients.energy_kcal ?? '?'} kcal</span>
                {recipe.name !== undefined && <button className="link small" onClick={() => setRecipe({ ...recipe, ingredients: [...recipe.ingredients, { foodId: f.id, quantity: 1, unit: 'serving' }] })}>+ recipe</button>}</li>))}</ul>
          </section>
          <section className="card">
            <h3>New recipe</h3>
            <div className="row wrap">
              <label>Name<input aria-label="Recipe name" value={recipe.name} onChange={(e) => setRecipe({ ...recipe, name: e.target.value })} /></label>
              <label>Yield (servings)<input aria-label="Yield" size={4} value={recipe.yieldServings} onChange={(e) => setRecipe({ ...recipe, yieldServings: Number(e.target.value) })} /></label>
            </div>
            <ul className="items small">{recipe.ingredients.map((i, n) => (
              <li key={n}>{foods.find((f) => f.id === i.foodId)?.name}
                <input aria-label={`Quantity ${n}`} size={4} value={i.quantity} onChange={(e) => { const ing = [...recipe.ingredients]; ing[n] = { ...i, quantity: Number(e.target.value) }; setRecipe({ ...recipe, ingredients: ing }); }} />
                <select value={i.unit} onChange={(e) => { const ing = [...recipe.ingredients]; ing[n] = { ...i, unit: e.target.value }; setRecipe({ ...recipe, ingredients: ing }); }}><option value="serving">servings</option><option value="g">g</option></select>
              </li>))}</ul>
            <button className="primary" disabled={!recipe.name || !recipe.ingredients.length} onClick={() => run(async () => {
              await post('/api/recipes', recipe); setRecipe({ name: '', yieldServings: 4, ingredients: [] }); setRecipes(await get('/api/recipes'));
            })}>Save recipe</button>
          </section>
        </div>
      </div>
    </div>
  );
}
