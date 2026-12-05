export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}
// Not-found is used for records the actor may not see, so existence is not disclosed.
export const notFound = () => new HttpError(404, 'Not found');
export const forbidden = (m = 'Forbidden') => new HttpError(403, m);
export const badRequest = (m: string, details?: unknown) => new HttpError(400, m, details);
export const conflict = (m: string, details?: unknown) => new HttpError(409, m, details);
