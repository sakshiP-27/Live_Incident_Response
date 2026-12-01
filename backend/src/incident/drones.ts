import { parseTopic } from '@cockpit/protocol';
import type { DeviceInfo } from '@cockpit/protocol';
import { bugs } from './bugs.js';

export interface AttrEntry {
  payload: unknown;
  /** Server clock (ms) when this value last arrived. */
  updatedAt: number;
  /** How far behind the source clock the value was when it arrived (ms), if the payload carries a timestamp. */
  lagMs: number;
}

export interface DroneView {
  id: string;
  name: string;
  attrs: Record<string, AttrEntry>;
}

/** Attributes kept when a client asks for the low-bandwidth view. */
export const ESSENTIAL_ATTRS = new Set(['global_position', 'battery', 'flight_status', 'heartbeat', 'video']);

function payloadTimestamp(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  for (const key of ['timestamp', 'system_time', 'device_heartbeat_timestamp']) {
    const v = p[key];
    if (typeof v === 'number' && v > 1e12) return v;
  }
  return null;
}

/**
 * Remembers the last value of every telemetry attribute of every drone.
 * Attributes are not fixed: any attribute the simulator publishes is kept as is.
 */
export class DroneTracker {
  private devices: DeviceInfo[] = [];
  private data = new Map<string, Map<string, AttrEntry>>();
  private simConnected = true;

  setSimConnected(v: boolean): void {
    this.simConnected = v;
  }

  isSimConnected(): boolean {
    return this.simConnected;
  }

  ingest(topic: string, payload: unknown, now = Date.now()): void {
    if (topic === 'devices') {
      if (Array.isArray(payload)) {
        this.devices = payload as DeviceInfo[];
        const ids = new Set(this.devices.map((d) => d.id));
        for (const id of this.data.keys()) if (!ids.has(id)) this.data.delete(id);
      }
      return;
    }
    const parsed = parseTopic(topic);
    if (!parsed) return;
    let deviceId = parsed.deviceId;
    const attribute = String(parsed.attribute);
    if (bugs.has('telemetry-wrong-drone') && attribute === 'global_position') {
      if (deviceId === 'drone-2') deviceId = 'drone-3';
      else if (deviceId === 'drone-3') deviceId = 'drone-2';
    }
    let attrs = this.data.get(deviceId);
    if (!attrs) this.data.set(deviceId, (attrs = new Map()));
    const ts = payloadTimestamp(payload);
    attrs.set(attribute, { payload, updatedAt: now, lagMs: ts === null ? 0 : Math.max(0, now - ts) });
  }

  drones(): DroneView[] {
    return this.devices
      .filter((d) => d.type === 'drone')
      .map((d) => ({
        id: d.id,
        name: d.name,
        attrs: Object.fromEntries(this.data.get(d.id) ?? []),
      }));
  }
}

/** Pulls a position out of whatever the drone reports. */
export function positionOf(view: DroneView): { lat: number; lng: number; updatedAt: number; lagMs: number } | null {
  const gp = view.attrs.global_position;
  const p = (gp?.payload as { position?: { latitude?: number; longitude?: number } } | undefined)?.position;
  if (gp && typeof p?.latitude === 'number' && typeof p?.longitude === 'number') {
    return { lat: p.latitude, lng: p.longitude, updatedAt: gp.updatedAt, lagMs: gp.lagMs };
  }
  return null;
}
