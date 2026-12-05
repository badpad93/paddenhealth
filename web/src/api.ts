export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(method !== 'GET' ? { 'X-FHT-CSRF': '1' } : {}),
      ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : undefined;
  if (!res.ok) throw new ApiError(res.status, json?.error ?? res.statusText, json?.details);
  return json as T;
}
export const get = <T = any>(u: string) => api<T>('GET', u);
export const post = <T = any>(u: string, b?: unknown) => api<T>('POST', u, b ?? {});
export const patch = <T = any>(u: string, b: unknown) => api<T>('PATCH', u, b);
export const put = <T = any>(u: string, b: unknown) => api<T>('PUT', u, b);
export const del = <T = any>(u: string) => api<T>('DELETE', u);

export interface Profile {
  id: string; displayName: string; kind: 'adult' | 'managed'; role: 'admin' | 'member'; timeZone: string;
  hasLogin: boolean; isMe: boolean; access: Record<string, 'view' | 'edit' | null>;
}
export interface Occurrence {
  id: string; eventId: string; seriesId: string | null; originalStart: string | null; recurring: boolean;
  type: string; title: string; location: string | null; start: string; end: string; timeZone: string;
  status: string; flexibility: 'fixed' | 'flexible'; flexWindow: string | null; flexStart: string | null; flexEnd: string | null;
  source: string; locked: boolean; manualOverride: boolean; completed: boolean; subjectProfileId: string | null;
  participants: { profileId: string; role: string }[]; visitId: string | null; canEdit: boolean; version: number;
}
export const EVENT_TYPES = ['work', 'appointment', 'workout', 'meal', 'medication', 'task', 'other'] as const;
export const TYPE_LABEL: Record<string, string> = { work: 'Work', appointment: 'Appointment', workout: 'Workout', meal: 'Meal', medication: 'Medication', task: 'Follow-up task', other: 'Other' };
