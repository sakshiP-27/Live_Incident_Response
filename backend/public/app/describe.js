import { MARKER_KINDS, ROLES } from './util.js';

/** Plain-language line for an event. Used by the live activity log and the review page. */
export function describe(ev, nameOf, state) {
  const d = ev.data || {};
  const who = ev.actor ? nameOf(ev.actor) : 'System';
  switch (ev.type) {
    case 'incident.started':
      return { cat: 'incident', icon: '🚨', text: `Incident "${d.name}" started` };
    case 'incident.location':
      return { cat: 'incident', icon: '🔥', text: `${who} set the incident location${d.label ? ` (${d.label})` : ''}`, at: { lat: d.lat, lng: d.lng } };
    case 'incident.ended':
      return { cat: 'incident', icon: '🏁', text: `${who} ended the incident` };
    case 'participant.joined':
      return { cat: 'people', icon: '➕', text: `${d.participant.name} joined (${ROLES[d.participant.role] || d.participant.role})` };
    case 'participant.connected':
      return { cat: 'people', icon: '🟢', text: `${nameOf(d.id)} reconnected` };
    case 'participant.disconnected':
      return { cat: 'people', icon: '🔴', text: `${nameOf(d.id)} lost connection` };
    case 'participant.left':
      return { cat: 'people', icon: '➖', text: `${nameOf(d.id)} left the incident` };
    case 'participant.location':
      return { cat: 'location', icon: '📡', text: `${nameOf(d.id)} location update`, at: { lat: d.lat, lng: d.lng } };
    case 'owner.transferred':
      return { cat: 'people', icon: '🔁', text: `${nameOf(d.from)} handed over to ${nameOf(d.to)}` };
    case 'marker.added': {
      const k = MARKER_KINDS[d.marker.kind] || MARKER_KINDS.poi;
      return { cat: 'map', icon: k.icon, text: `${who} marked ${k.label.toLowerCase()}${d.marker.label ? `: ${d.marker.label}` : ''}`, at: { lat: d.marker.coords[0][0], lng: d.marker.coords[0][1] }, markerId: d.marker.id };
    }
    case 'marker.replaced': {
      const k = MARKER_KINDS[d.marker.kind] || MARKER_KINDS.poi;
      return { cat: 'map', icon: '♻', text: `${who} updated ${k.label.toLowerCase()}${d.marker.label ? `: ${d.marker.label}` : ''}. The old one no longer applies`, at: { lat: d.marker.coords[0][0], lng: d.marker.coords[0][1] }, markerId: d.marker.id };
    }
    case 'marker.removed':
      return { cat: 'map', icon: '🗑', text: `${who} removed a map marker` };
    case 'message.sent': {
      const m = d.message;
      if (m.private && !m.text) return { cat: 'chat', icon: '🔒', text: 'Private message' };
      const to = m.to.type === 'all' ? 'everyone' : (m.recipients || []).map(nameOf).join(', ');
      return { cat: 'chat', icon: m.urgent ? '🚨' : '💬', text: `${nameOf(m.from)} to ${to}: ${m.text}` };
    }
    case 'message.delivered':
      return { cat: 'receipt', icon: '✓', text: `${nameOf(d.pid)} received a message` };
    case 'message.acked':
      return { cat: 'receipt', icon: '✓✓', text: `${nameOf(d.pid)} confirmed a message` };
    case 'share.added':
      return { cat: 'share', icon: '📷', text: `${who} shared ${d.share.hasImage ? 'a photo' : 'a note'}${d.share.text ? `: ${d.share.text}` : ''}`, at: d.share.ref && d.share.ref.lat !== undefined ? { lat: d.share.ref.lat, lng: d.share.ref.lng } : null };
    case 'request.created':
      return { cat: 'request', icon: '🙋', text: `${who} asked the drone team: ${d.request.text}` };
    case 'request.updated':
      return { cat: 'request', icon: '✅', text: `${who} marked a drone request ${d.status}` };
    case 'drone.sample':
      return { cat: 'drone', icon: '🛩', text: `${d.name || d.id} at ${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}${typeof d.battery === 'number' ? ` · battery ${Math.round(d.battery)}%` : ''}${d.status ? ` · ${d.status}` : ''}`, at: { lat: d.lat, lng: d.lng } };
    case 'drone.freshness':
      return { cat: 'drone', icon: '📶', text: `${d.id} data is now ${d.state.toUpperCase()}` };
    case 'drone.alert':
      return { cat: 'drone', icon: '⚠', text: `${d.id}: ${d.message}` };
    case 'sim.status':
      return { cat: 'drone', icon: d.connected ? '🟢' : '🔴', text: `Drone data source ${d.connected ? 'connected' : 'disconnected'}` };
    default:
      return { cat: 'other', icon: '•', text: ev.type };
  }
}

export const CATEGORIES = {
  incident: 'Incident',
  people: 'People',
  map: 'Map',
  chat: 'Messages',
  receipt: 'Receipts',
  share: 'Shared',
  request: 'Requests',
  drone: 'Drones',
  location: 'Locations',
  other: 'Other',
};
