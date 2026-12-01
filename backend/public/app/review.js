import { replay, briefing } from './shared/reducer.js';
import { MapView } from './mapview.js';
import { describe, CATEGORIES } from './describe.js';
import { h, $, fmtDuration, fmtClock, ROLES, MARKER_KINDS } from './util.js';

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checks the hash chain in the browser, so the reviewer does not have to trust the server's word for it. */
async function verifyChain(events) {
  let prev = 'genesis';
  for (const ev of events) {
    if (ev.prevHash !== prev) return { ok: false, at: ev.seq };
    const hash = await sha256(prev + JSON.stringify([ev.seq, ev.ts, ev.type, ev.actor, ev.data]));
    if (hash !== ev.hash) return { ok: false, at: ev.seq };
    prev = hash;
  }
  return { ok: true };
}

export function keyMoments(events, nameOf) {
  const out = [];
  let firstPerson = false;
  let lastFresh = {};
  for (const ev of events) {
    const d = ev.data || {};
    if (ev.type === 'incident.started') out.push({ ev, label: 'Incident started' });
    if (ev.type === 'marker.added' && d.marker.kind === 'person' && !firstPerson) {
      firstPerson = true;
      out.push({ ev, label: `Person first marked by ${nameOf(ev.actor)}`, at: { lat: d.marker.coords[0][0], lng: d.marker.coords[0][1] } });
    }
    if (ev.type === 'marker.replaced' && d.marker.kind === 'nogo') out.push({ ev, label: `No-go area changed by ${nameOf(ev.actor)}` });
    if (ev.type === 'message.sent' && d.message.urgent) out.push({ ev, label: `Urgent message from ${nameOf(d.message.from)}: ${d.message.text}` });
    if (ev.type === 'drone.alert' && d.level !== 'info') out.push({ ev, label: d.message });
    if (ev.type === 'participant.joined' && d.participant.role !== 'drone_operator' && out.filter((o) => o.ev.type === 'participant.joined').length < 8) out.push({ ev, label: `${d.participant.name} (${ROLES[d.participant.role] || d.participant.role}) joined` });
    if (ev.type === 'drone.freshness') {
      if (lastFresh[d.id] && lastFresh[d.id] !== d.state && d.state !== 'live') out.push({ ev, label: `${d.id} data became ${d.state}` });
      lastFresh[d.id] = d.state;
    }
    if (ev.type === 'owner.transferred') out.push({ ev, label: `Handover from ${nameOf(d.from)} to ${nameOf(d.to)}` });
    if (ev.type === 'incident.ended') out.push({ ev, label: 'Incident ended' });
  }
  return out;
}

export async function mountReview(root, { id, key }) {
  root.replaceChildren(h('div', { class: 'center-card' }, 'Loading the record…'));
  const res = await fetch(`/api/incidents/${encodeURIComponent(id)}/record?key=${encodeURIComponent(key)}`);
  if (!res.ok) return root.replaceChildren(h('div', { class: 'center-card', testid: 'review-denied' }, h('h2', {}, 'Record not available'), h('p', { class: 'muted' }, 'The link is wrong or you do not have access to this record.')));
  const rec = await res.json();
  const events = rec.events;
  const final = replay(events);
  const nameOf = (pid) => final.participants[pid]?.name || 'Someone';
  const start = final.incident.startedAt;
  const end = final.incident.endedAt || rec.serverNow;
  const chain = await verifyChain(events);

  const slider = h('input', { type: 'range', min: start, max: end, value: end, step: 1000, testid: 'replay-slider', 'aria-label': 'Replay time', style: 'width:100%' });
  const timeLabel = h('div', { class: 'muted', testid: 'replay-time' });
  const stateBox = h('div', { class: 'replay-state', testid: 'replay-state' });
  const list = h('div', { class: 'log', testid: 'review-events' });
  const filter = h('select', { testid: 'review-filter', 'aria-label': 'Filter' }, h('option', { value: 'default' }, 'Key activity'), h('option', { value: 'all' }, 'Everything'), ...Object.entries(CATEGORIES).map(([k, v]) => h('option', { value: k }, v)));
  const search = h('input', { placeholder: 'Search the record…', testid: 'review-search', 'aria-label': 'Search' });
  const moments = keyMoments(events, nameOf);

  const summary = h(
    'div',
    { class: 'review-head', testid: 'review-summary' },
    h('h2', { testid: 'review-name' }, final.incident.name),
    h('div', { class: 'row' }, h('span', { class: `pill ${chain.ok && rec.verified ? 'ok' : 'bad'}`, testid: 'integrity' }, chain.ok && rec.verified ? 'Record verified: not altered' : 'Record integrity check FAILED'), h('span', { class: 'pill', testid: 'review-status' }, final.incident.status === 'closed' ? 'Closed (read-only)' : 'Still active'), h('span', { class: 'muted' }, `${new Date(start).toLocaleString()} → ${final.incident.endedAt ? new Date(end).toLocaleString() : 'ongoing'} · ${fmtDuration(end - start)} · ${events.length} events`)),
    h('div', { class: 'row' }, h('button', { testid: 'btn-print', onclick: () => window.print() }, 'Print report'), h('button', { testid: 'btn-download', onclick: () => download(`incident-${rec.id}.json`, JSON.stringify(rec, null, 2)) }, 'Download record (JSON)')),
  );
  const momentsBox = h('div', { class: 'moments', testid: 'key-moments' }, h('h4', {}, 'Key moments'), ...moments.map((m) => h('button', { class: 'moment', testid: 'moment', onclick: () => seek(m.ev.ts) }, h('span', { class: 'time' }, fmtClock(m.ev.ts)), ' ', m.label)));
  const report = reportNode();

  const layout = h(
    'div',
    { class: 'review' },
    summary,
    h('div', { class: 'review-body' }, h('section', { class: 'mapcol' }, h('div', { id: 'rmap', testid: 'review-map' })), h('aside', { class: 'side' }, h('div', { class: 'panels review-panels' }, slider, timeLabel, stateBox, momentsBox, h('div', { class: 'row' }, filter, search), list))),
    report,
  );
  root.replaceChildren(layout);
  const mv = new MapView($('#rmap', layout), { center: [final.incident.site.lat, final.incident.site.lng], zoom: 17 });

  function renderAt(t) {
    const s = replay(events, t);
    timeLabel.textContent = `${new Date(t).toLocaleTimeString()} (${fmtDuration(t - start)} into the incident)`;
    mv.syncIncident(s.incident?.location);
    mv.syncMarkers(
      Object.values(s.markers).map((m) => ({ id: m.id, kind: m.kind, shape: m.shape, label: m.label, coords: m.coords, faded: m.status !== 'active' })).filter((m) => (m.faded ? false : true)),
    );
    mv.syncPeople(Object.values(s.participants).filter((p) => p.location && p.status !== 'left').map((p) => ({ id: p.id, name: p.name, role: p.role, lat: p.location.lat, lng: p.location.lng, state: p.status === 'online' ? 'live' : 'disconnected' })));
    mv.syncDrones(Object.values(s.drones).filter((d) => typeof d.lat === 'number').map((d) => ({ id: d.id, name: d.name || d.id, lat: d.lat, lng: d.lng, yaw: d.yaw, state: d.freshness || 'live', flight: d.status })));
    const b = briefing(s, t);
    stateBox.replaceChildren(
      h('div', { testid: 'replay-people' }, `${b.online} of ${b.total} people present`),
      h('div', { testid: 'replay-markers' }, `${Object.values(s.markers).filter((m) => m.status === 'active').length} active map markers`),
      h('div', { testid: 'replay-messages' }, `${Object.values(s.messages).length} messages so far`),
      b.open.length ? h('div', {}, `${b.open.length} open drone requests`) : null,
    );
  }
  function seek(t) {
    slider.value = t;
    renderAt(t);
    const ev = events.find((e) => e.ts >= t);
    const d = ev && describe(ev, nameOf, final);
    if (d?.at) mv.flyTo(d.at.lat, d.at.lng, 18);
  }
  function renderList() {
    const noisy = new Set(['receipt', 'location']);
    const q = search.value.trim().toLowerCase();
    const rows = events
      .map((ev) => ({ ev, d: describe(ev, nameOf, final) }))
      .filter(({ d, ev }) => (filter.value === 'all' ? true : filter.value === 'default' ? !noisy.has(d.cat) && ev.type !== 'drone.sample' : d.cat === filter.value))
      .filter(({ d }) => !q || d.text.toLowerCase().includes(q));
    list.replaceChildren(
      ...rows.map(({ ev, d }) =>
        h('div', { class: `log-row cat-${d.cat}`, testid: 'review-row', dataset: { seq: ev.seq, type: ev.type, actor: ev.actor || '' }, onclick: () => seek(ev.ts) }, h('span', { class: 'time' }, fmtClock(ev.ts)), h('span', { class: 'ic' }, d.icon), h('span', { class: 'tx' }, d.text)),
      ),
    );
  }
  slider.addEventListener('input', () => renderAt(Number(slider.value)));
  filter.addEventListener('change', renderList);
  search.addEventListener('input', renderList);
  renderList();
  renderAt(end);
  mv.invalidate();
  mv.fitAll();

  function reportNode() {
    const people = Object.values(final.participants);
    const counts = (t) => events.filter((e) => e.type === t).length;
    return h(
      'section',
      { class: 'report', testid: 'report' },
      h('h3', {}, `Incident report: ${final.incident.name}`),
      h('p', {}, `Started ${new Date(start).toLocaleString()}, ${final.incident.endedAt ? `ended ${new Date(end).toLocaleString()}` : 'still active'}. Duration ${fmtDuration(end - start)}.`),
      h('h4', {}, 'Who took part'),
      h('table', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Role'), h('th', {}, 'Joined'), h('th', {}, 'Left / last seen')), ...people.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, ROLES[p.role] || p.role), h('td', {}, fmtClock(p.joinedAt)), h('td', {}, p.leftAt ? fmtClock(p.leftAt) : fmtClock(p.lastSeenAt))))),
      h('h4', {}, 'Activity'),
      h('p', {}, `${counts('message.sent')} messages, ${counts('marker.added') + counts('marker.replaced')} map markers, ${counts('share.added')} shared items, ${counts('request.created')} requests to the drone team.`),
      h('h4', {}, 'Key moments'),
      h('ol', {}, ...moments.map((m) => h('li', {}, `${fmtClock(m.ev.ts)} ${m.label}`))),
      h('h4', {}, 'Integrity'),
      h('p', {}, `Final hash ${rec.finalHash}. ${chain.ok ? 'Chain verified in this browser.' : `Chain broken at event ${chain.at}.`}`),
    );
  }
}

function download(name, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
  document.body.append(a);
  a.click();
  a.remove();
}
