/**
 * One place that defines when information counts as live, delayed or stale.
 * The same numbers are sent to every client in the snapshot, so the whole product agrees.
 */
export type Freshness = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export interface Thresholds {
  /** Telemetry from drones (1-2 Hz sources). */
  telemetry: { liveMs: number; delayedMs: number; lagDelayedMs: number };
  /** Participant GPS reports (a phone reports every few seconds). */
  location: { liveMs: number; delayedMs: number };
  /** Video: ms without a new frame. */
  video: { liveMs: number; delayedMs: number };
  /** A participant with no movement for this long gets a "not moving" badge. */
  stationaryMs: number;
  /** Client treats the server as gone when no tick arrives for this long. */
  serverSilentMs: number;
}

export const THRESHOLDS: Thresholds = {
  telemetry: { liveMs: 3000, delayedMs: 8000, lagDelayedMs: 1500 },
  location: { liveMs: 15000, delayedMs: 45000 },
  video: { liveMs: 1500, delayedMs: 4000 },
  stationaryMs: 120000,
  serverSilentMs: 5000,
};

export function telemetryFreshness(updatedAt: number | undefined, lagMs: number, now: number): Freshness {
  if (updatedAt === undefined) return 'unavailable';
  const age = now - updatedAt;
  const t = THRESHOLDS.telemetry;
  if (age > t.delayedMs) return 'stale';
  if (age > t.liveMs || lagMs > t.lagDelayedMs) return 'delayed';
  return 'live';
}
