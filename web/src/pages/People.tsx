import React, { useEffect, useState } from 'react';
import { get, post, put } from '../api';
import { ErrorNote, useApp } from '../App';

const CATS: [string, string][] = [
  ['calendar', 'Calendar'], ['availability', 'Free/busy only'], ['visits', 'Visits & documents'], ['medications', 'Medications'],
  ['measurements', 'Health data'], ['fitness', 'Workouts & goals'], ['nutrition', 'Meals & nutrition'],
];

export function PeoplePage() {
  const { me, profiles, refreshProfiles, nameOf } = useApp();
  const [grants, setGrants] = useState<any[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [np, setNp] = useState({ displayName: '', kind: 'managed', birthDate: '' });
  const [invite, setInvite] = useState<{ name: string; code: string } | null>(null);
  const [grantee, setGrantee] = useState('');
  const load = () => get('/api/grants').then(setGrants, setErr);
  useEffect(() => { load(); }, []);
  const adults = profiles.filter((p) => p.kind === 'adult' && p.role !== 'admin');
  const levelOf = (g: string, s: string, c: string) => grants.find((x) => x.grantee_profile_id === g && x.subject_profile_id === s && x.category === c)?.level ?? '';

  async function setLevel(subject: string, category: string, level: string) {
    try { await put('/api/grants', { granteeProfileId: grantee, subjectProfileId: subject, category, level: level || null }); await load(); } catch (e) { setErr(e); }
  }

  return (
    <div>
      <header className="page-head"><h1>People & sharing</h1></header>
      <ErrorNote error={err} />
      <section className="card notice">
        <strong>Who can see what.</strong> The household admin ({profiles.find((p) => p.role === 'admin')?.displayName}) can see every record imported into this household,
        including health data synced from a member's phone. Other adults see only their own records plus what is shared with them below, by person, category and view/edit level.
        Accompanying someone to an appointment shows the event on your calendar but does not add their clinical details to your history.
      </section>

      <section className="card">
        <h3>Household members</h3>
        <table className="table">
          <thead><tr><th>Name</th><th>Type</th><th>Sign-in</th><th /></tr></thead>
          <tbody>
            {profiles.map((p) => (
              <tr key={p.id}>
                <td><a href={`#/profile/${p.id}`}>{p.displayName}</a>{p.isMe ? ' (you)' : ''}</td>
                <td>{p.kind === 'managed' ? 'Managed profile (no login)' : p.role === 'admin' ? 'Adult · admin' : 'Adult'}</td>
                <td>{p.kind === 'managed' ? '—' : p.hasLogin ? 'Connected' : 'Not yet'}</td>
                <td>{me.isAdmin && p.kind === 'adult' && !p.hasLogin && (
                  <button className="small" onClick={async () => { try { const r = await post(`/api/profiles/${p.id}/invite`); setInvite({ name: p.displayName, code: r.code }); } catch (e) { setErr(e); } }}>Create invite</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {invite && <p className="notice">Give this one-time code to {invite.name}: <code>{invite.code}</code>. They choose "Join with invite" on the sign-in page.</p>}
        {me.isAdmin && (
          <form className="row wrap" onSubmit={async (e) => {
            e.preventDefault();
            try { await post('/api/profiles', { displayName: np.displayName, kind: np.kind, birthDate: np.birthDate || null }); setNp({ displayName: '', kind: 'managed', birthDate: '' }); await refreshProfiles(); } catch (er) { setErr(er); }
          }}>
            <input aria-label="Name" placeholder="Name" value={np.displayName} onChange={(e) => setNp({ ...np, displayName: e.target.value })} required />
            <select aria-label="Profile type" value={np.kind} onChange={(e) => setNp({ ...np, kind: e.target.value })}>
              <option value="managed">Managed profile (child, no login)</option><option value="adult">Adult member</option>
            </select>
            <input aria-label="Birth date" type="date" value={np.birthDate} onChange={(e) => setNp({ ...np, birthDate: e.target.value })} />
            <button className="primary" type="submit">Add person</button>
          </form>
        )}
      </section>

      {(me.isAdmin || adults.length > 0) && (
        <section className="card">
          <h3>Sharing</h3>
          <label>Share with
            <select value={grantee} onChange={(e) => setGrantee(e.target.value)}>
              <option value="">Choose an adult…</option>
              {adults.filter((a) => a.id !== me.profileId).map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}
            </select>
          </label>
          {grantee && (
            <table className="table">
              <thead><tr><th>Whose records</th>{CATS.map(([c, l]) => <th key={c}>{l}</th>)}</tr></thead>
              <tbody>
                {profiles.filter((s) => s.id !== grantee && (me.isAdmin || s.id === me.profileId)).map((s) => (
                  <tr key={s.id}>
                    <td>{nameOf(s.id)}</td>
                    {CATS.map(([c]) => (
                      <td key={c}>
                        <select aria-label={`${nameOf(s.id)} ${c}`} value={levelOf(grantee, s.id, c)} onChange={(e) => setLevel(s.id, c, e.target.value)}>
                          <option value="">None</option><option value="view">View</option>{c !== 'availability' && <option value="edit">Edit</option>}
                        </select>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
