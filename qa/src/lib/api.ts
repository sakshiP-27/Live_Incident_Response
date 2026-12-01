import { createHash } from 'node:crypto';
import { io } from 'socket.io-client';

export const BASE = process.env.BASE_URL ?? 'http://localhost:4000';

export async function jget<T = any>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`);
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`);
  return (await r.json()) as T;
}

export async function jpost<T = any>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} -> ${r.status}`), { status: r.status, body: json });
  return json as T;
}

export const sim = {
  state: () => jget('/api/control/state'),
  command: (deviceId: string, type: 'takeoff' | 'land') => jpost('/api/control/command', { deviceId, type }),
  reset: async () => {
    await jpost('/api/control/sim', { action: 'reset' });
    return jpost('/api/control/sim', { action: 'start' });
  },
  start: () => jpost('/api/control/sim', { action: 'start' }),
  fault: (kind: string, extra: Record<string, unknown> = {}) => jpost('/api/control/fault', { kind, ...extra }),
  clearFaults: () => jpost('/api/control/fault', undefined, 'DELETE'),
  health: () => jget('/api/health'),
};

export interface Created {
  id: string;
  joinToken: string;
  ownerKey: string;
  joinUrl: string;
}

export async function createIncident(name: string): Promise<Created> {
  return jpost('/api/incidents', { name, location: { lat: 18.5613, lng: 73.6944, label: 'Site' } });
}

export async function record(id: string, key: string) {
  return jget(`/api/incidents/${id}/record?key=${encodeURIComponent(key)}`);
}

export function verifyChain(events: any[]): { ok: boolean; at?: number } {
  let prev = 'genesis';
  for (const ev of events) {
    if (ev.prevHash !== prev) return { ok: false, at: ev.seq };
    const h = createHash('sha256').update(prev + JSON.stringify([ev.seq, ev.ts, ev.type, ev.actor, ev.data])).digest('hex');
    if (h !== ev.hash) return { ok: false, at: ev.seq };
    prev = h;
  }
  return { ok: true };
}

/** A participant that speaks the socket protocol directly (no browser). Used to probe the server. */
export function rawClient(token: string, name: string, opts: { ownerKey?: string; role?: string } = {}) {
  const socket = io(`${BASE}/incident`, { transports: ['websocket'], reconnection: false });
  const events: any[] = [];
  socket.on('event', (e) => events.push(e));
  const call = (type: string, payload: unknown): Promise<any> => new Promise((res) => socket.timeout(5000).emit(type, payload, (err: unknown, r: any) => res(err ? { ok: false, error: 'timeout' } : r)));
  const join = () =>
    new Promise<any>((res) => {
      const go = () => socket.emit('join', { token, name, role: opts.role ?? 'other', ownerKey: opts.ownerKey }, res);
      if (socket.connected) go();
      else socket.once('connect', go);
    });
  return { socket, events, call, join, close: () => socket.close() };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs = 8000, everyMs = 250): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch {
      /* retry */
    }
    await sleep(everyMs);
  }
  return null;
}

export function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLng = (b.lng - a.lng) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
