// The single place on the client that turns "how old is this" into live / delayed / stale /
// disconnected / unavailable. Thresholds come from the server (same numbers for everyone).

export const bugsActive = new Set();

export const DEFAULT_THRESHOLDS = {
  telemetry: { liveMs: 3000, delayedMs: 8000, lagDelayedMs: 1500 },
  location: { liveMs: 15000, delayedMs: 45000 },
  video: { liveMs: 1500, delayedMs: 4000 },
  stationaryMs: 120000,
  serverSilentMs: 5000,
};

export const LABELS = {
  live: 'LIVE',
  delayed: 'DELAYED',
  stale: 'STALE',
  disconnected: 'DISCONNECTED',
  unavailable: 'UNAVAILABLE',
};

/**
 * ctx: { now, thresholds, viewerOnline, sourceOnline }
 * viewerOnline=false means this browser lost its connection: nothing it shows can be called live.
 */
export function telemetryState(entry, ctx) {
  if (!entry) return 'unavailable';
  if (!ctx.viewerOnline) return 'disconnected';
  if (ctx.sourceOnline === false) return 'disconnected';
  const t = ctx.thresholds.telemetry;
  const age = ctx.now - entry.updatedAt;
  if (bugsActive.has('stale-looks-live') && age > t.delayedMs) return 'live';
  if (age > t.delayedMs) return 'stale';
  if (age > t.liveMs || (entry.lagMs || 0) > t.lagDelayedMs) return 'delayed';
  return 'live';
}

export function locationState(person, ctx) {
  if (!person || !person.locationAt) return 'unavailable';
  if (person.status === 'left') return 'unavailable';
  if (!ctx.viewerOnline || person.status === 'offline') return 'disconnected';
  const t = ctx.thresholds.location;
  const age = ctx.now - person.locationAt;
  if (bugsActive.has('stale-looks-live') && age > t.delayedMs) return 'live';
  if (age > t.delayedMs) return 'stale';
  if (age > t.liveMs) return 'delayed';
  return 'live';
}

/** lastFrameAt: client clock of the last decoded video frame. */
export function videoState({ enabled, lastFrameAt, reconnecting }, ctx) {
  if (!enabled) return 'unavailable';
  if (!ctx.viewerOnline) return 'disconnected';
  if (!lastFrameAt) return reconnecting ? 'stale' : 'unavailable';
  const t = ctx.thresholds.video;
  const age = Date.now() - lastFrameAt;
  if (bugsActive.has('video-frozen-live') && !reconnecting) return 'live';
  if (age > t.delayedMs) return 'stale';
  if (age > t.liveMs) return 'delayed';
  return 'live';
}

/** The worst of several states, for a one-glance summary. */
const ORDER = ['live', 'delayed', 'stale', 'disconnected', 'unavailable'];
export function worst(states) {
  let w = 'live';
  for (const s of states) if (ORDER.indexOf(s) > ORDER.indexOf(w)) w = s;
  return w;
}
