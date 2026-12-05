import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { ApiError, get, post, Profile } from './api';
import { AuthPage } from './pages/Auth';
import { CalendarPage } from './pages/Calendar';
import { VisitPage } from './pages/Visit';
import { PeoplePage } from './pages/People';
import { ProfilePage } from './pages/ProfilePage';
import { EventPage } from './pages/EventPage';
import { IntegrationsPage } from './pages/Integrations';
import { HistoryPage } from './pages/History';
import { FoodPage } from './pages/Food';

export interface Me { profileId: string; displayName: string; isAdmin: boolean; householdId: string }
interface Ctx { me: Me; profiles: Profile[]; refreshProfiles: () => Promise<void>; nameOf: (id: string | null | undefined) => string }
const AppCtx = createContext<Ctx>(null as any);
export const useApp = () => useContext(AppCtx);

export function useHashRoute(): [string[], (to: string) => void] {
  const parse = () => (window.location.hash.replace(/^#\/?/, '') || 'calendar').split('?')[0].split('/');
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [route, (to: string) => { window.location.hash = to; }];
}
export const navigate = (to: string) => { window.location.hash = to; };

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [route] = useHashRoute();
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLoadError(null);
      setMe(await get<Me>('/api/me'));
      setProfiles(await get<Profile[]>('/api/profiles'));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else setLoadError(e instanceof ApiError ? `The server answered ${e.status} (${e.message}).` : 'The server could not be reached.');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (loadError && !me) return (
    <div className="auth"><div className="card auth-card" role="alert">
      <h1>Family Health</h1>
      <p>Can't connect to the Family Health server. {loadError}</p>
      <p className="muted small">If you just deployed, check that the API service is running and that the site's /api address points to it.</p>
      <button className="primary" onClick={load}>Try again</button>
    </div></div>
  );
  if (me === undefined) return <div className="loading">Loading…</div>;
  if (me === null) return <AuthPage onSignedIn={load} />;

  const nameOf = (id: string | null | undefined) => profiles.find((p) => p.id === id)?.displayName ?? 'Someone';
  const ctx: Ctx = { me, profiles, refreshProfiles: load, nameOf };
  const [page, arg] = route;
  const tab = (key: string, label: string) => <a href={`#/${key}`} className={page === key ? 'active' : ''}>{label}</a>;

  return (
    <AppCtx.Provider value={ctx}>
      <div className="shell">
        <nav className="sidebar">
          <div className="brand">Family Health</div>
          {tab('calendar', 'Calendar')}
          {tab('food', 'Food & meals')}
          {tab('people', 'People & sharing')}
          {tab('integrations', 'Integrations')}
          {tab('history', 'Change history')}
          <div className="sidebar-section">People</div>
          {profiles.map((p) => (
            <a key={p.id} href={`#/profile/${p.id}`} className={page === 'profile' && arg === p.id ? 'active' : ''}>
              {p.displayName}{p.kind === 'managed' ? ' ·  managed' : ''}
            </a>
          ))}
          <div className="sidebar-footer">
            <div className="muted">Signed in as {me.displayName}{me.isAdmin ? ' (admin)' : ''}</div>
            <button className="link" onClick={async () => { await post('/api/auth/logout'); setMe(null); }}>Sign out</button>
          </div>
        </nav>
        <main className="content">
          {page === 'calendar' && <CalendarPage />}
          {page === 'people' && <PeoplePage />}
          {page === 'integrations' && <IntegrationsPage />}
          {page === 'history' && <HistoryPage />}
          {page === 'food' && <FoodPage />}
          {page === 'visit' && arg && <VisitPage id={arg} />}
          {page === 'event' && arg && <EventPage id={decodeURIComponent(arg)} />}
          {page === 'profile' && arg && <ProfilePage id={arg} />}
        </main>
      </div>
    </AppCtx.Provider>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="error" role="alert">{error instanceof Error ? error.message : String(error)}</div>;
}
