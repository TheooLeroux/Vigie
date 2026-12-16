export class ApiError extends Error {
  retryAfter?: number;
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

// Only explicitly transient read failures qualify for a delayed assessment.
export class TemporaryReadError extends ApiError {
  constructor(message: string, status = 502, readonly delay = 0) {
    super(message, status);
    this.retryAfter = Date.now() + delay;
  }
}

export function temporaryReadDelay(response: Response) {
  if (![408, 429, 500, 502, 503, 504].includes(response.status)) return;
  const header = response.headers.get("Retry-After") || "";
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 250;
}
