import { createHash, randomBytes } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { emptyState, reduce, distanceM } from '../../public/app/shared/reducer.js';
import type { IncidentEvent } from '../../public/app/shared/reducer.js';
import { bugs } from './bugs.js';
import { DroneTracker, ESSENTIAL_ATTRS, positionOf } from './drones.js';
import { THRESHOLDS, telemetryFreshness } from './freshness.js';
import type { Freshness } from './freshness.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const NS = '/incident';
const HEARTBEAT_TIMEOUT_MS = 8000;
const LOCATION_LOG_EVERY_MS = 10000;
const SAMPLE_EVERY_MS = 5000;
const LOW_BATTERY = 20;
const MAX_IMAGE_BYTES = 600_000;
const DEFAULT_SITE = { lat: 18.5613, lng: 73.6944 };

interface Media {
  mime: string;
  buf: Buffer;
}

export interface Incident {
  id: string;
  joinToken: string;
  ownerKey: string;
  state: any;
  events: IncidentEvent[];
  lastHash: string;
  media: Map<string, Media>;
  resumeKeys: Map<string, string>;
  sockets: Map<string, { socket: Socket; pid: string; lite: boolean }>;
  lastHb: Map<string, number>;
  lastLocLog: Map<string, { at: number; lat: number; lng: number }>;
  droneFresh: Map<string, Freshness>;
  lastSample: Map<string, number>;
  lowBatteryAlerted: Set<string>;
  idCounter: number;
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const validLat = (v: unknown): v is number => typeof v === 'number' && v >= -90 && v <= 90;
const validLng = (v: unknown): v is number => typeof v === 'number' && v >= -180 && v <= 180;

export function hashEvent(prev: string, ev: Omit<IncidentEvent, 'hash' | 'prevHash'>): string {
  return createHash('sha256')
    .update(prev + JSON.stringify([ev.seq, ev.ts, ev.type, ev.actor, ev.data]))
    .digest('hex');
}

export class IncidentService {
  readonly incidents = new Map<string, Incident>();
  private byToken = new Map<string, Incident>();
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private io: Server, readonly drones: DroneTracker) {
    io.of(NS).on('connection', (socket) => this.onConnection(socket));
    this.timer = setInterval(() => this.sweep(), 1000);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---------- creation / lookup ----------

  create(input: { name?: unknown; site?: any; location?: any }): Incident {
    const n = ++this.counter;
    const weak = bugs.has('weak-token');
    const inc: Incident = {
      id: weak ? `inc-${n}` : `inc_${randomBytes(5).toString('hex')}`,
      joinToken: weak ? `inc-${n}` : randomBytes(24).toString('base64url'),
      ownerKey: randomBytes(24).toString('base64url'),
      state: emptyState(),
      events: [],
      lastHash: 'genesis',
      media: new Map(),
      resumeKeys: new Map(),
      sockets: new Map(),
      lastHb: new Map(),
      lastLocLog: new Map(),
      droneFresh: new Map(),
      lastSample: new Map(),
      lowBatteryAlerted: new Set(),
      idCounter: 0,
    };
    const site = validLat(input.site?.lat) && validLng(input.site?.lng) ? { lat: input.site.lat, lng: input.site.lng } : DEFAULT_SITE;
    const loc = validLat(input.location?.lat) && validLng(input.location?.lng)
      ? { lat: input.location.lat, lng: input.location.lng, label: str(input.location.label, 60) }
      : null;
    this.incidents.set(inc.id, inc);
    this.byToken.set(inc.joinToken, inc);
    this.append(inc, 'incident.started', null, { id: inc.id, name: str(input.name, 80) || 'Untitled incident', site, location: loc });
    this.append(inc, 'sim.status', null, { connected: this.drones.isSimConnected() });
    return inc;
  }

  byJoinToken(token: string): Incident | undefined {
    return this.byToken.get(token);
  }

  isActive(inc: Incident): boolean {
    return inc.state.incident?.status === 'active';
  }

  // ---------- event log ----------

  append(inc: Incident, type: string, actor: string | null, data: any): IncidentEvent {
    const base = { seq: inc.events.length + 1, ts: Date.now(), type, actor, data };
    const hash = hashEvent(inc.lastHash, base);
    const ev: IncidentEvent = { ...base, prevHash: inc.lastHash, hash };
    inc.lastHash = hash;
    inc.events.push(ev);
    reduce(inc.state, ev);
    for (const { socket, pid } of inc.sockets.values()) socket.emit('event', this.redact(inc, ev, pid));
    return ev;
  }

  private isPrivate(m: any): boolean {
    return !!m && m.to && m.to.type !== 'all';
  }

  private involved(m: any, pid: string): boolean {
    return m.from === pid || (m.recipients || []).includes(pid);
  }

  redact(inc: Incident, ev: IncidentEvent, pid: string): IncidentEvent {
    if (ev.type === 'message.sent') {
      const m = ev.data.message;
      if (this.isPrivate(m) && !this.involved(m, pid)) {
        return { ...ev, data: { message: { id: m.id, from: m.from, ts: m.ts, to: { type: m.to.type, ids: [] }, recipients: [], private: true } } };
      }
    }
    if (ev.type === 'message.delivered' || ev.type === 'message.acked') {
      const m = inc.state.messages[ev.data.id];
      if (m && this.isPrivate(m) && !this.involved(m, pid)) return { ...ev, data: {} };
    }
    return ev;
  }

  private snapshotFor(inc: Incident, pid: string) {
    let events = inc.events.map((e) => this.redact(inc, e, pid));
    if (bugs.has('late-join-no-history')) {
      events = events.filter((e) => !e.type.startsWith('message.') && !e.type.startsWith('marker.') && !e.type.startsWith('share.'));
    }
    return { events, config: THRESHOLDS, serverNow: Date.now(), you: pid, lastSeq: inc.events.length };
  }

  // ---------- sockets ----------

  private onConnection(socket: Socket): void {
    const ctx = (): { inc: Incident; pid: string } | null => (socket.data.ctx as { inc: Incident; pid: string } | undefined) ?? null;
    const guarded =
      (fn: (c: { inc: Incident; pid: string }, payload: any, ack: (r: any) => void) => void) =>
      (payload: any, ack?: (r: any) => void) => {
        const reply = (r: any) => typeof ack === 'function' && ack(r);
        const c = ctx();
        if (!c) return reply({ ok: false, error: 'not_joined' });
        if (!this.isActive(c.inc) && !bugs.has('closed-accepts-writes') && !bugs.has('ended-still-open')) {
          return reply({ ok: false, error: 'incident_closed' });
        }
        c.inc.lastHb.set(c.pid, Date.now());
        this.markOnline(c.inc, c.pid);
        try {
          fn(c, payload ?? {}, reply);
        } catch (e) {
          reply({ ok: false, error: (e as Error).message });
        }
      };

    socket.on('join', (payload: any, ack?: (r: any) => void) => {
      const reply = (r: any) => typeof ack === 'function' && ack(r);
      try {
        reply(this.join(socket, payload ?? {}));
      } catch (e) {
        reply({ ok: false, error: (e as Error).message });
      }
    });

    socket.on('hb', guarded((_c, _p, reply) => reply({ ok: true, serverNow: Date.now() })));

    socket.on('mode', guarded((c, p, reply) => {
      const entry = c.inc.sockets.get(socket.id);
      if (entry) entry.lite = !!p.lite;
      reply({ ok: true });
    }));

    socket.on('location', guarded((c, p, reply) => {
      if (!validLat(p.lat) || !validLng(p.lng)) return reply({ ok: false, error: 'bad_location' });
      const data = { id: c.pid, lat: p.lat, lng: p.lng, acc: num(p.acc) ?? 0 };
      const now = Date.now();
      reduce(c.inc.state, { seq: c.inc.state.seq, ts: now, type: 'participant.location', actor: c.pid, data });
      for (const e of c.inc.sockets.values()) e.socket.emit('loc', { ...data, ts: now });
      const last = c.inc.lastLocLog.get(c.pid);
      if (!last || now - last.at > LOCATION_LOG_EVERY_MS || distanceM(last, data) > 25) {
        c.inc.lastLocLog.set(c.pid, { at: now, lat: data.lat, lng: data.lng });
        this.append(c.inc, 'participant.location', c.pid, data);
      }
      reply({ ok: true });
    }));

    socket.on('marker:add', guarded((c, p, reply) => {
      const shape = ['point', 'line', 'area'].includes(p.shape) ? p.shape : 'point';
      const need = shape === 'point' ? 1 : shape === 'line' ? 2 : 3;
      const coords = Array.isArray(p.coords) ? p.coords.slice(0, 200) : [];
      if (coords.length < need || !coords.every((q: any) => Array.isArray(q) && validLat(q[0]) && validLng(q[1]))) {
        return reply({ ok: false, error: 'bad_geometry' });
      }
      const marker = {
        id: `mk_${++c.inc.idCounter}`,
        kind: ['nogo', 'hazard', 'staging', 'person', 'search', 'poi'].includes(p.kind) ? p.kind : 'poi',
        shape,
        coords: shape === 'point' ? [coords[0]] : coords,
        label: str(p.label, 60),
        note: str(p.note, 300),
        by: c.pid,
        at: Date.now(),
        assignedTo: str(p.assignedTo, 60),
      };
      const old = typeof p.replaces === 'string' ? c.inc.state.markers[p.replaces] : null;
      if (old && old.status === 'active') this.append(c.inc, 'marker.replaced', c.pid, { oldId: old.id, marker });
      else this.append(c.inc, 'marker.added', c.pid, { marker });
      reply({ ok: true, id: marker.id });
    }));

    socket.on('marker:remove', guarded((c, p, reply) => {
      const m = c.inc.state.markers[p.id];
      if (!m || m.status !== 'active') return reply({ ok: false, error: 'not_found' });
      this.append(c.inc, 'marker.removed', c.pid, { id: m.id });
      reply({ ok: true });
    }));

    socket.on('message:send', guarded((c, p, reply) => {
      const text = str(p.text, 500);
      if (!text) return reply({ ok: false, error: 'empty' });
      const people = Object.values(c.inc.state.participants) as any[];
      const type = p.to?.type === 'direct' || p.to?.type === 'group' ? p.to.type : 'all';
      let recipients: string[];
      if (type === 'all') recipients = people.filter((x) => x.status !== 'left' && x.id !== c.pid).map((x) => x.id);
      else {
        const ids: string[] = Array.isArray(p.to.ids) ? p.to.ids : [];
        recipients = ids.filter((id) => c.inc.state.participants[id] && id !== c.pid);
        if (!recipients.length) return reply({ ok: false, error: 'no_recipients' });
      }
      const message = {
        id: `ms_${++c.inc.idCounter}`,
        from: c.pid,
        ts: Date.now(),
        text,
        urgent: !!p.urgent,
        to: { type, ids: type === 'all' ? [] : recipients },
        recipients,
        ref: this.cleanRef(p.ref),
      };
      const actor = bugs.has('audit-wrong-actor') ? this.ownerId(c.inc) ?? c.pid : c.pid;
      this.append(c.inc, 'message.sent', actor, { message });
      reply({ ok: true, id: message.id });
    }));

    socket.on('message:ack', guarded((c, p, reply) => {
      const m = c.inc.state.messages[p.id];
      if (!m || !(m.recipients || []).includes(c.pid)) return reply({ ok: false });
      if (bugs.has('urgent-no-receipts') && m.urgent) return reply({ ok: true });
      const kind = p.kind === 'acked' ? 'acked' : 'delivered';
      if (kind === 'delivered' && m.delivered[c.pid]) return reply({ ok: true });
      if (kind === 'acked' && m.acked[c.pid]) return reply({ ok: true });
      this.append(c.inc, kind === 'acked' ? 'message.acked' : 'message.delivered', c.pid, { id: m.id, pid: c.pid });
      reply({ ok: true });
    }));

    socket.on('share:add', guarded((c, p, reply) => {
      const id = `sh_${++c.inc.idCounter}`;
      let hasImage = false;
      if (typeof p.image === 'string') {
        const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(p.image);
        if (!match) return reply({ ok: false, error: 'bad_image' });
        const buf = Buffer.from(match[2], 'base64');
        if (buf.length > MAX_IMAGE_BYTES) return reply({ ok: false, error: 'image_too_large' });
        c.inc.media.set(id, { mime: match[1], buf });
        hasImage = true;
      }
      const text = str(p.text, 300);
      if (!hasImage && !text) return reply({ ok: false, error: 'empty' });
      const share = {
        id,
        by: c.pid,
        ts: Date.now(),
        text,
        hasImage,
        source: ['upload', 'drone-frame', 'note'].includes(p.source) ? p.source : 'note',
        ref: this.cleanRef(p.ref),
        capturedAt: num(p.capturedAt) ?? Date.now(),
      };
      this.append(c.inc, 'share.added', c.pid, { share });
      reply({ ok: true, id });
    }));

    socket.on('request:create', guarded((c, p, reply) => {
      const text = str(p.text, 300);
      if (!text) return reply({ ok: false, error: 'empty' });
      const request = {
        id: `rq_${++c.inc.idCounter}`,
        by: c.pid,
        ts: Date.now(),
        kind: ['look', 'follow', 'show', 'other'].includes(p.kind) ? p.kind : 'other',
        text,
        droneId: str(p.droneId, 40) || null,
        ref: this.cleanRef(p.ref),
      };
      this.append(c.inc, 'request.created', c.pid, { request });
      reply({ ok: true, id: request.id });
    }));

    socket.on('request:update', guarded((c, p, reply) => {
      const r = c.inc.state.requests[p.id];
      const me = c.inc.state.participants[c.pid];
      if (!r) return reply({ ok: false, error: 'not_found' });
      if (me.role !== 'drone_operator' && !me.isOwner && r.by !== c.pid) return reply({ ok: false, error: 'forbidden' });
      if (!['ack', 'done', 'declined'].includes(p.status)) return reply({ ok: false, error: 'bad_status' });
      this.append(c.inc, 'request.updated', c.pid, { id: r.id, status: p.status, by: c.pid });
      reply({ ok: true });
    }));

    socket.on('incident:location', guarded((c, p, reply) => {
      const me = c.inc.state.participants[c.pid];
      if (!me.isOwner && me.role !== 'drone_operator') return reply({ ok: false, error: 'forbidden' });
      if (!validLat(p.lat) || !validLng(p.lng)) return reply({ ok: false, error: 'bad_location' });
      this.append(c.inc, 'incident.location', c.pid, { lat: p.lat, lng: p.lng, label: str(p.label, 60) });
      reply({ ok: true });
    }));

    socket.on('owner:transfer', guarded((c, p, reply) => {
      const me = c.inc.state.participants[c.pid];
      const to = c.inc.state.participants[p.to];
      if (!me?.isOwner) return reply({ ok: false, error: 'forbidden' });
      if (!to || to.status === 'left') return reply({ ok: false, error: 'not_found' });
      this.append(c.inc, 'owner.transferred', c.pid, { from: c.pid, to: to.id });
      reply({ ok: true });
    }));

    socket.on('incident:end', guarded((c, _p, reply) => {
      const me = c.inc.state.participants[c.pid];
      if (!me?.isOwner) return reply({ ok: false, error: 'forbidden' });
      this.end(c.inc, c.pid);
      reply({ ok: true });
    }));

    socket.on('leave', guarded((c, _p, reply) => {
      this.append(c.inc, 'participant.left', c.pid, { id: c.pid });
      reply({ ok: true });
      c.inc.sockets.delete(socket.id);
      socket.data.ctx = null;
    }));

    socket.on('disconnect', () => {
      const c = ctx();
      if (!c) return;
      c.inc.sockets.delete(socket.id);
      const stillThere = [...c.inc.sockets.values()].some((s) => s.pid === c.pid);
      const p = c.inc.state.participants[c.pid];
      if (!stillThere && p && p.status === 'online' && this.isActive(c.inc) && !bugs.has('presence-never-offline')) {
        this.append(c.inc, 'participant.disconnected', c.pid, { id: c.pid });
      }
    });
  }

  private cleanRef(ref: any): any {
    if (!ref || typeof ref !== 'object') return null;
    const out: any = {};
    if (['marker', 'point', 'drone', 'share', 'participant'].includes(ref.kind)) out.kind = ref.kind;
    else return null;
    if (typeof ref.id === 'string') out.id = ref.id.slice(0, 40);
    if (validLat(ref.lat) && validLng(ref.lng)) {
      out.lat = ref.lat;
      out.lng = ref.lng;
    }
    for (const k of ['heading', 'battery', 'height']) if (num(ref[k]) !== null) out[k] = ref[k];
    if (typeof ref.label === 'string') out.label = ref.label.slice(0, 60);
    return out;
  }

  private ownerId(inc: Incident): string | null {
    return (Object.values(inc.state.participants) as any[]).find((p) => p.isOwner)?.id ?? null;
  }

  private join(socket: Socket, p: any) {
    const inc = typeof p.token === 'string' ? this.byToken.get(p.token) : undefined;
    if (!inc) return { ok: false, error: 'not_found' };
    if (!this.isActive(inc) && !bugs.has('ended-still-open')) return { ok: false, error: 'incident_closed' };
    const name = str(p.name, 40);
    if (!name) return { ok: false, error: 'name_required' };
    const role = ['drone_operator', 'site', 'fire', 'police', 'medical', 'utility', 'management', 'other'].includes(p.role) ? p.role : 'other';
    const isOwnerKey = typeof p.ownerKey === 'string' && p.ownerKey === inc.ownerKey;

    let pid: string | null = null;
    if (typeof p.resumeKey === 'string') {
      for (const [id, key] of inc.resumeKeys) if (key === p.resumeKey) pid = id;
    }
    if (!pid && isOwnerKey) pid = this.ownerId(inc);
    const now = Date.now();
    let resumeKey: string;
    if (pid && inc.state.participants[pid]) {
      resumeKey = inc.resumeKeys.get(pid) as string;
      const prev = inc.state.participants[pid];
      if (prev.status !== 'online') this.append(inc, 'participant.connected', pid, { id: pid });
    } else {
      pid = `p_${++inc.idCounter}`;
      resumeKey = randomBytes(18).toString('base64url');
      inc.resumeKeys.set(pid, resumeKey);
      const hasOwner = !!this.ownerId(inc);
      this.append(inc, 'participant.joined', pid, {
        participant: { id: pid, name, role, status: 'online', joinedAt: now, lastSeenAt: now, isOwner: isOwnerKey && !hasOwner },
      });
    }
    inc.lastHb.set(pid, now);
    socket.data.ctx = { inc, pid };
    inc.sockets.set(socket.id, { socket, pid, lite: false });
    return { ok: true, participantId: pid, resumeKey, incidentId: inc.id, ...this.snapshotFor(inc, pid) };
  }

  private markOnline(inc: Incident, pid: string): void {
    const p = inc.state.participants[pid];
    if (p && p.status === 'offline') this.append(inc, 'participant.connected', pid, { id: pid });
  }

  end(inc: Incident, actor: string | null): void {
    if (!this.isActive(inc)) return;
    this.append(inc, 'incident.ended', actor, {});
    if (bugs.has('ended-still-open') || bugs.has('closed-accepts-writes')) return;
    const sockets = [...inc.sockets.values()];
    setTimeout(() => {
      for (const s of sockets) s.socket.disconnect(true);
      inc.sockets.clear();
    }, 300);
  }

  // ---------- telemetry in, once per second out ----------

  onSimStatus(connected: boolean): void {
    this.drones.setSimConnected(connected);
    for (const inc of this.incidents.values()) if (this.isActive(inc)) this.append(inc, 'sim.status', null, { connected });
  }

  onAlert(topic: string, payload: any): void {
    const parts = topic.split('/');
    const droneId = parts[1];
    for (const inc of this.incidents.values()) {
      if (!this.isActive(inc)) continue;
      this.append(inc, 'drone.alert', null, {
        id: droneId,
        level: str(payload?.level, 10) || 'info',
        code: str(payload?.code, 40),
        message: str(payload?.message, 200),
      });
    }
  }

  private sweep(): void {
    const now = Date.now();
    const drones = this.drones.drones();
    for (const inc of this.incidents.values()) {
      if (!this.isActive(inc)) continue;
      // presence: no heartbeat for a while means the person lost connection
      if (!bugs.has('presence-never-offline')) {
        for (const p of Object.values(inc.state.participants) as any[]) {
          if (p.status !== 'online') continue;
          const hb = inc.lastHb.get(p.id) ?? 0;
          if (now - hb > HEARTBEAT_TIMEOUT_MS) this.append(inc, 'participant.disconnected', p.id, { id: p.id });
        }
      }
      // drone events for the record
      for (const d of drones) {
        const pos = positionOf(d);
        const state = this.drones.isSimConnected() ? telemetryFreshness(pos?.updatedAt, pos?.lagMs ?? 0, now) : 'disconnected';
        if (inc.droneFresh.get(d.id) !== state) {
          inc.droneFresh.set(d.id, state);
          this.append(inc, 'drone.freshness', null, { id: d.id, state });
        }
        if (pos && now - (inc.lastSample.get(d.id) ?? 0) >= SAMPLE_EVERY_MS) {
          inc.lastSample.set(d.id, now);
          const battery = (d.attrs.battery?.payload as any)?.percent;
          const fs = (d.attrs.flight_status?.payload as any)?.flight_status;
          const yaw = (d.attrs.attitude?.payload as any)?.yaw;
          this.append(inc, 'drone.sample', null, { id: d.id, name: d.name, lat: pos.lat, lng: pos.lng, battery, status: fs, yaw });
          if (typeof battery === 'number' && battery <= LOW_BATTERY && !inc.lowBatteryAlerted.has(d.id)) {
            inc.lowBatteryAlerted.add(d.id);
            this.append(inc, 'drone.alert', null, { id: d.id, level: 'warning', code: 'LOW_BATTERY', message: `${d.name} battery at ${Math.round(battery)}%` });
          }
        }
      }
      // live stream to everyone in the incident
      for (const { socket, lite } of inc.sockets.values()) {
        socket.emit('drones', {
          t: now,
          simConnected: this.drones.isSimConnected(),
          drones: drones.map((d) => ({
            id: d.id,
            name: d.name,
            attrs: lite ? Object.fromEntries(Object.entries(d.attrs).filter(([k]) => ESSENTIAL_ATTRS.has(k))) : d.attrs,
          })),
        });
      }
    }
  }

  // ---------- read access ----------

  media(inc: Incident, id: string): Media | undefined {
    return inc.media.get(id);
  }

  verify(inc: Incident): boolean {
    let prev = 'genesis';
    for (const ev of inc.events) {
      if (ev.prevHash !== prev || ev.hash !== hashEvent(prev, ev)) return false;
      prev = ev.hash as string;
    }
    return true;
  }
}
