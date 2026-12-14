import { ApiError } from "./http";

export class HostingObservationFailure extends ApiError {
  constructor(message: string, status: number, readonly opened: boolean) { super(message, status); }
}

export type WatchIncident = {
  openedAt: string;
  attempts: number;
  lastAttemptAt: string;
  retryAt: string;
  reason: string;
};

type PreviousFailure = { incident?: WatchIncident; error?: string | null; lastAttemptAt?: string | null; attemptedAt?: string };

// Existing failed inventories and scan reports already generated an alert before
// migration. Continue their episode until the first verified recovery.
export function recordWatchFailure(previous: PreviousFailure | null | undefined, reason: string, now: number, retryAfter = 0) {
  const prior = previous?.incident;
  const attempts = (prior?.attempts ?? (previous?.error ? 1 : 0)) + 1;
  const durable = /\b(?:401|403|404|405)\b/.test(reason);
  // A temporary gateway failure must not leave the inventory stale for six hours.
  const gateway = /\b(?:429|502|503|504)\b/.test(reason);
  const delays = durable ? [30, 360] : gateway ? [5, 15, 30, 60] : [5, 15, 60, 360];
  const retryTime = Math.max(now + delays[Math.min(attempts - 1, delays.length - 1)] * 60_000, retryAfter);
  const at = new Date(now).toISOString();
  const incident: WatchIncident = {
    openedAt: prior?.openedAt || (previous?.error && (previous.lastAttemptAt || previous.attemptedAt)) || at,
    attempts, reason, lastAttemptAt: at, retryAt: new Date(retryTime).toISOString(),
  };
  return { incident, opened: !prior && !previous?.error };
}
