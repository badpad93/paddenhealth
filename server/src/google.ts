// Google Calendar adapter. `GoogleCalendarApi` is implemented by:
//  - GoogleHttpApi: the real REST client (OAuth2). UNVERIFIED until exercised with an authorized test account.
//  - FakeGoogleCalendar (FIXTURE): an in-memory simulation of the behaviours the sync engine relies on
//    (sync tokens, paging, recurring instances, etags/If-Match, client-supplied ids, cancellations, failures).
import crypto from 'node:crypto';
import { config } from './config';
import { decryptString, encryptString } from './crypto';

export interface GTime { dateTime?: string; date?: string; timeZone?: string }
export interface GEvent {
  id: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  start?: GTime;
  end?: GTime;
  recurrence?: string[];
  recurringEventId?: string;
  originalStartTime?: GTime;
  etag?: string;
  updated?: string;
  extendedProperties?: { private?: Record<string, string> };
}
export interface GCalendar { id: string; summary: string; accessRole: string }

export class GoogleError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface ConnectionCtx { connectionId: string; tokensEncrypted: string | null }

export interface GoogleCalendarApi {
  listCalendars(conn: ConnectionCtx): Promise<GCalendar[]>;
  /** Pages of changes. With a sync token: changes since; without: full listing. Throws 410 if the token expired. */
  listChanges(conn: ConnectionCtx, calendarId: string, syncToken: string | null): AsyncIterable<{ items: GEvent[]; nextSyncToken?: string }>;
  get(conn: ConnectionCtx, calendarId: string, eventId: string): Promise<GEvent | null>;
  insert(conn: ConnectionCtx, calendarId: string, ev: GEvent): Promise<GEvent>;          // 409 if id exists
  patch(conn: ConnectionCtx, calendarId: string, eventId: string, ev: Partial<GEvent>, ifMatch?: string): Promise<GEvent>; // 412 on etag mismatch
}

/** Google's instance id convention: `<recurringEventId>_<YYYYMMDDTHHMMSSZ>`. */
export const instanceId = (masterId: string, originalStart: Date) =>
  `${masterId}_${originalStart.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`;

/** Client-supplied id: Google accepts base32hex (0-9a-v); a uuid without dashes is valid and makes inserts retry-safe. */
export const deterministicId = (eventId: string) => 'fht' + eventId.replace(/-/g, '');

// ------------------------------------------------------------------------------------------------
// FIXTURE: in-memory Google Calendar. Used by tests and by the dev "fixture" connection.
// ------------------------------------------------------------------------------------------------
interface FakeCal { meta: GCalendar; events: Map<string, GEvent & { _seq: number }> }

export class FakeGoogleCalendar implements GoogleCalendarApi {
  readonly fixture = true;
  private cals = new Map<string, FakeCal>();
  private seq = 0;
  pageSize = 50;
  /** Failure injection: throw a network error after yielding this many pages. */
  failAfterPages: number | null = null;
  calls: string[] = [];

  addCalendar(id: string, summary: string, accessRole = 'owner') { this.cals.set(id, { meta: { id, summary, accessRole }, events: new Map() }); }
  private cal(id: string) { const c = this.cals.get(id); if (!c) throw new GoogleError(404, 'calendar not found'); return c; }
  private stamp(ev: GEvent): GEvent & { _seq: number } {
    this.seq += 1;
    return { ...ev, etag: `"${this.seq}"`, updated: new Date(Date.UTC(2027, 0, 1) + this.seq * 1000).toISOString(), _seq: this.seq };
  }
  private clean(e: GEvent & { _seq?: number }): GEvent { const { _seq, ...rest } = e; return structuredClone(rest); }

  async listCalendars() { return [...this.cals.values()].map((c) => c.meta); }

  async *listChanges(_conn: ConnectionCtx, calendarId: string, syncToken: string | null) {
    this.calls.push(`list:${calendarId}:${syncToken ?? 'full'}`);
    const c = this.cal(calendarId);
    let since = 0;
    if (syncToken) {
      const m = /^tok-(\d+)$/.exec(syncToken);
      if (!m) throw new GoogleError(410, 'sync token invalid');
      since = +m[1];
    }
    const all = [...c.events.values()].filter((e) => e._seq > since && (syncToken || e.status !== 'cancelled')).sort((a, b) => a._seq - b._seq);
    const token = `tok-${this.seq}`;
    let pages = 0;
    for (let i = 0; i < Math.max(all.length, 1); i += this.pageSize) {
      if (this.failAfterPages !== null && pages >= this.failAfterPages) { this.failAfterPages = null; throw new GoogleError(503, 'simulated network failure'); }
      const last = i + this.pageSize >= all.length;
      pages += 1;
      yield { items: all.slice(i, i + this.pageSize).map((e) => this.clean(e)), nextSyncToken: last ? token : undefined };
    }
  }

  async get(_c: ConnectionCtx, calendarId: string, eventId: string) {
    const e = this.cal(calendarId).events.get(eventId);
    return e ? this.clean(e) : null;
  }

  async insert(_c: ConnectionCtx, calendarId: string, ev: GEvent) {
    this.calls.push(`insert:${ev.id}`);
    const c = this.cal(calendarId);
    if (!['owner', 'writer'].includes(c.meta.accessRole)) throw new GoogleError(403, 'read-only calendar');
    const id = ev.id || crypto.randomBytes(10).toString('hex');
    if (c.events.has(id)) throw new GoogleError(409, 'duplicate');
    const stored = this.stamp({ ...ev, id, status: ev.status ?? 'confirmed' });
    c.events.set(id, stored);
    return this.clean(stored);
  }

  async patch(_c: ConnectionCtx, calendarId: string, eventId: string, patch: Partial<GEvent>, ifMatch?: string) {
    this.calls.push(`patch:${eventId}`);
    const c = this.cal(calendarId);
    if (!['owner', 'writer'].includes(c.meta.accessRole)) throw new GoogleError(403, 'read-only calendar');
    let cur = c.events.get(eventId);
    if (!cur) {
      // Patching a not-yet-materialised instance of a recurring event.
      const i = eventId.lastIndexOf('_');
      const master = i > 0 ? c.events.get(eventId.slice(0, i)) : undefined;
      if (!master?.recurrence) throw new GoogleError(404, 'not found');
      const orig = eventId.slice(i + 1).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
      const dur = +new Date(master.end!.dateTime!) - +new Date(master.start!.dateTime!);
      cur = this.stamp({ id: eventId, status: 'confirmed', summary: master.summary, recurringEventId: master.id,
        originalStartTime: { dateTime: new Date(orig).toISOString(), timeZone: master.start!.timeZone },
        start: { dateTime: new Date(orig).toISOString(), timeZone: master.start!.timeZone },
        end: { dateTime: new Date(+new Date(orig) + dur).toISOString(), timeZone: master.end!.timeZone },
        extendedProperties: master.extendedProperties });
    } else if (ifMatch && ifMatch !== cur.etag) {
      throw new GoogleError(412, 'precondition failed');
    }
    const stored = this.stamp({ ...cur, ...patch, id: eventId });
    c.events.set(eventId, stored);
    return this.clean(stored);
  }

  // ---- helpers that simulate a person editing in Google Calendar (fixtures for tests) ----
  userCreate(calendarId: string, ev: Omit<GEvent, 'id' | 'status'> & { id?: string }) {
    const id = ev.id ?? 'g' + crypto.randomBytes(6).toString('hex');
    const stored = this.stamp({ status: 'confirmed', ...ev, id });
    this.cal(calendarId).events.set(id, stored);
    return id;
  }
  userEdit(calendarId: string, eventId: string, patch: Partial<GEvent>) { return this.patch({ connectionId: '', tokensEncrypted: null }, calendarId, eventId, patch); }
  userMoveInstance(calendarId: string, masterId: string, originalStart: Date, start: Date, end: Date) {
    return this.userEdit(calendarId, instanceId(masterId, originalStart), { start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() } });
  }
  userCancel(calendarId: string, eventId: string) { return this.userEdit(calendarId, eventId, { status: 'cancelled' }); }
  peek(calendarId: string) { return [...this.cal(calendarId).events.values()].map((e) => this.clean(e)); }
}

// ------------------------------------------------------------------------------------------------
// Real Google Calendar REST client (UNVERIFIED without live credentials).
// ------------------------------------------------------------------------------------------------
interface Tokens { access_token: string; refresh_token?: string; expires_at: number }
const API = 'https://www.googleapis.com/calendar/v3';
export const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events'];

export function googleAuthUrl(state: string) {
  const p = new URLSearchParams({
    client_id: config.googleClientId, redirect_uri: config.googleRedirectUri, response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state, include_granted_scopes: 'true',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

export async function exchangeGoogleCode(code: string): Promise<string> {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: config.googleClientId, client_secret: config.googleClientSecret, redirect_uri: config.googleRedirectUri, grant_type: 'authorization_code' }),
  });
  if (!r.ok) throw new GoogleError(r.status, 'token exchange failed');
  const j = await r.json();
  return encryptString(JSON.stringify({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000 }));
}

export class GoogleHttpApi implements GoogleCalendarApi {
  /** Called when tokens are refreshed so the caller can persist the new encrypted blob. */
  constructor(private onTokens: (connectionId: string, encrypted: string) => Promise<void>) {}

  private async token(conn: ConnectionCtx): Promise<string> {
    if (!conn.tokensEncrypted) throw new GoogleError(401, 'connection has no tokens');
    const t: Tokens = JSON.parse(decryptString(conn.tokensEncrypted));
    if (t.expires_at > Date.now()) return t.access_token;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.googleClientId, client_secret: config.googleClientSecret, refresh_token: t.refresh_token ?? '', grant_type: 'refresh_token' }),
    });
    if (!r.ok) throw new GoogleError(401, 'token refresh failed');
    const j = await r.json();
    const next: Tokens = { access_token: j.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000 };
    conn.tokensEncrypted = encryptString(JSON.stringify(next));
    await this.onTokens(conn.connectionId, conn.tokensEncrypted);
    return next.access_token;
  }

  private async call(conn: ConnectionCtx, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(`${API}${path}`, {
        method, headers: { Authorization: `Bearer ${await this.token(conn)}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      if ((r.status === 429 || r.status >= 500) && attempt < 4) { await new Promise((res) => setTimeout(res, 2 ** attempt * 500)); continue; }
      if (r.status === 404 && method === 'GET') return null;
      if (!r.ok) throw new GoogleError(r.status, `Google API ${method} ${path.split('?')[0]} -> ${r.status}`);
      return r.status === 204 ? null : r.json();
    }
  }

  async listCalendars(conn: ConnectionCtx) {
    const j = await this.call(conn, 'GET', '/users/me/calendarList?maxResults=250');
    return (j?.items ?? []).map((c: any) => ({ id: c.id, summary: c.summaryOverride ?? c.summary, accessRole: c.accessRole }));
  }

  async *listChanges(conn: ConnectionCtx, calendarId: string, syncToken: string | null) {
    let pageToken: string | undefined;
    do {
      const p = new URLSearchParams({ maxResults: '250', showDeleted: 'true', singleEvents: 'false' });
      if (syncToken) p.set('syncToken', syncToken);
      else p.set('timeMin', new Date(Date.now() - 90 * 86400e3).toISOString());
      if (pageToken) p.set('pageToken', pageToken);
      const j = await this.call(conn, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events?${p}`);
      pageToken = j.nextPageToken;
      yield { items: j.items ?? [], nextSyncToken: j.nextSyncToken };
    } while (pageToken);
  }

  async get(conn: ConnectionCtx, calendarId: string, eventId: string) {
    return this.call(conn, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
  }
  async insert(conn: ConnectionCtx, calendarId: string, ev: GEvent) {
    return this.call(conn, 'POST', `/calendars/${encodeURIComponent(calendarId)}/events`, ev);
  }
  async patch(conn: ConnectionCtx, calendarId: string, eventId: string, ev: Partial<GEvent>, ifMatch?: string) {
    return this.call(conn, 'PATCH', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, ev, ifMatch ? { 'If-Match': ifMatch } : {});
  }
}
