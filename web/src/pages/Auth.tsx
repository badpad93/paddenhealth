import React, { useState } from 'react';
import { post } from '../api';
import { ErrorNote } from '../App';

export function AuthPage({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'register' | 'invite'>('login');
  const [f, setF] = useState({ email: '', password: '', displayName: '', householdName: '', code: '' });
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    try {
      if (mode === 'login') await post('/api/auth/login', { email: f.email, password: f.password });
      if (mode === 'register') await post('/api/auth/register', { email: f.email, password: f.password, displayName: f.displayName, householdName: f.householdName, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      if (mode === 'invite') await post('/api/auth/accept-invite', { code: f.code, email: f.email, password: f.password });
      onSignedIn();
    } catch (e) { setErr(e); }
  }

  return (
    <div className="auth">
      <form className="card auth-card" onSubmit={submit}>
        <h1>Family Health Tracker</h1>
        <div className="tabs">
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>Sign in</button>
          <button type="button" className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>New household</button>
          <button type="button" className={mode === 'invite' ? 'active' : ''} onClick={() => setMode('invite')}>Join with invite</button>
        </div>
        {mode === 'register' && <>
          <label>Your name<input value={f.displayName} onChange={set('displayName')} required /></label>
          <label>Household name<input value={f.householdName} onChange={set('householdName')} required /></label>
          <p className="muted small">You will be the household admin. The admin can see all records imported into the household and decides who else can view or edit each person's records.</p>
        </>}
        {mode === 'invite' && <label>Invitation code<input value={f.code} onChange={set('code')} required /></label>}
        <label>Email<input type="email" value={f.email} onChange={set('email')} required autoComplete="username" /></label>
        <label>Password<input type="password" value={f.password} onChange={set('password')} required minLength={mode === 'login' ? 1 : 10} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} /></label>
        <ErrorNote error={err} />
        <button className="primary" type="submit">{mode === 'login' ? 'Sign in' : mode === 'register' ? 'Create household' : 'Join household'}</button>
      </form>
    </div>
  );
}
