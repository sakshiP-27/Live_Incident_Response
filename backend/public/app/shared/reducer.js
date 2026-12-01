// One reducer, four users: the server (authoritative state), the live client,
// the review page (replay to any moment) and the late-join briefing.
// An incident is nothing more than its ordered list of events.

export function emptyState() {
  return {
    incident: null,
    participants: {},
    markers: {},
    messages: {},
    shares: {},
    requests: {},
    drones: {},
    sim: { connected: true, since: null },
    seq: 0,
    lastTs: 0,
  };
}

export function distanceM(a, b) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Pure: returns the same state object, mutated. Callers that need history keep the events. */
export function reduce(state, ev) {
  const d = ev.data || {};
  state.seq = ev.seq;
  state.lastTs = ev.ts;
  switch (ev.type) {
    case 'incident.started':
      state.incident = {
        id: d.id,
        name: d.name,
        status: 'active',
        startedAt: ev.ts,
        endedAt: null,
        site: d.site,
        location: d.location || null,
      };
      break;
    case 'incident.location':
      if (state.incident) state.incident.location = { lat: d.lat, lng: d.lng, label: d.label || '', updatedAt: ev.ts };
      break;
    case 'incident.ended':
      if (state.incident) {
        state.incident.status = 'closed';
        state.incident.endedAt = ev.ts;
      }
      break;
    case 'participant.joined':
      state.participants[d.participant.id] = { ...d.participant };
      break;
    case 'participant.connected': {
      const p = state.participants[d.id];
      if (p) {
        p.status = 'online';
        p.lastSeenAt = ev.ts;
      }
      break;
    }
    case 'participant.disconnected': {
      const p = state.participants[d.id];
      if (p) {
        p.status = 'offline';
        p.lastSeenAt = ev.ts;
      }
      break;
    }
    case 'participant.left': {
      const p = state.participants[d.id];
      if (p) {
        p.status = 'left';
        p.leftAt = ev.ts;
      }
      break;
    }
    case 'participant.location': {
      const p = state.participants[d.id];
      if (p) {
        const prev = p.location;
        p.location = { lat: d.lat, lng: d.lng, acc: d.acc };
        p.locationAt = ev.ts;
        if (!prev || distanceM(prev, d) > 5) p.movedAt = ev.ts;
      }
      break;
    }
    case 'owner.transferred':
      for (const p of Object.values(state.participants)) p.isOwner = p.id === d.to;
      break;
    case 'marker.added':
      state.markers[d.marker.id] = { ...d.marker, status: 'active' };
      break;
    case 'marker.replaced': {
      const old = state.markers[d.oldId];
      if (old) {
        old.status = 'replaced';
        old.replacedBy = d.marker.id;
        old.replacedAt = ev.ts;
      }
      state.markers[d.marker.id] = { ...d.marker, status: 'active', replaces: d.oldId };
      break;
    }
    case 'marker.removed': {
      const m = state.markers[d.id];
      if (m) {
        m.status = 'removed';
        m.removedAt = ev.ts;
      }
      break;
    }
    case 'message.sent':
      state.messages[d.message.id] = { ...d.message, delivered: {}, acked: {} };
      break;
    case 'message.delivered': {
      const m = state.messages[d.id];
      if (m) m.delivered[d.pid] = ev.ts;
      break;
    }
    case 'message.acked': {
      const m = state.messages[d.id];
      if (m) m.acked[d.pid] = ev.ts;
      break;
    }
    case 'share.added':
      state.shares[d.share.id] = { ...d.share };
      break;
    case 'request.created':
      state.requests[d.request.id] = { ...d.request, status: 'open', updatedAt: ev.ts };
      break;
    case 'request.updated': {
      const r = state.requests[d.id];
      if (r) {
        r.status = d.status;
        r.handledBy = d.by;
        r.updatedAt = ev.ts;
      }
      break;
    }
    case 'drone.sample':
      state.drones[d.id] = { ...(state.drones[d.id] || {}), ...d, ts: ev.ts };
      break;
    case 'drone.freshness':
      state.drones[d.id] = { ...(state.drones[d.id] || { id: d.id }), freshness: d.state, freshnessAt: ev.ts };
      break;
    case 'drone.alert':
      state.drones[d.id] = { ...(state.drones[d.id] || { id: d.id }), lastAlert: { ...d, ts: ev.ts } };
      break;
    case 'sim.status':
      state.sim = { connected: d.connected, since: ev.ts };
      break;
    default:
      break;
  }
  return state;
}

export function replay(events, untilTs = Infinity) {
  const s = emptyState();
  for (const ev of events) {
    if (ev.ts > untilTs) break;
    reduce(s, ev);
  }
  return s;
}

/** A short, factual briefing for someone who just arrived. Built only from state. */
export function briefing(state, now) {
  const inc = state.incident;
  if (!inc) return null;
  const people = Object.values(state.participants);
  const online = people.filter((p) => p.status === 'online');
  const markers = Object.values(state.markers).filter((m) => m.status === 'active');
  const nogo = markers.filter((m) => m.kind === 'nogo');
  const open = Object.values(state.requests).filter((r) => r.status === 'open' || r.status === 'ack');
  const urgent = Object.values(state.messages)
    .filter((m) => m.urgent && m.text)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 3);
  const drones = Object.values(state.drones).filter((d) => d.lat !== undefined);
  return {
    runningMs: (inc.endedAt || now) - inc.startedAt,
    name: inc.name,
    online: online.length,
    total: people.length,
    roles: [...new Set(online.map((p) => p.role))],
    nogo,
    staging: markers.filter((m) => m.kind === 'staging'),
    hazards: markers.filter((m) => m.kind === 'hazard' || m.kind === 'person'),
    open,
    urgent,
    drones,
    simConnected: state.sim.connected,
  };
}
