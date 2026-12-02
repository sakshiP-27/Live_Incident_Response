import { emptyState, reduce, replay, briefing } from './shared/reducer.js';
import { bugsActive, DEFAULT_THRESHOLDS, LABELS, telemetryState, locationState, videoState, worst } from './freshness.js';
import { MapView } from './mapview.js';
import { playWhep } from './whep.js';
import { describe, CATEGORIES } from './describe.js';
import { h, $, logoMark, fmtDuration, fmtAgo, fmtClock, ROLES, ROLE_COLORS, MARKER_KINDS, toast, bearingToCompass, flatten, fmtValue } from './util.js';

/* global io */

const LITE_RTT_MS = 1500;

export function freshChip(state, extra = '', testid = null) {
  return h('span', { class: `chip fresh-${state}`, 'data-state': state, testid }, LABELS[state] + (extra ? ` · ${extra}` : ''));
}

export function mountRoom(root, { token, session, ownerKey }) {
  const S = {
    token,
    you: null,
    resumeKey: session.resumeKey || null,
    state: emptyState(),
    events: [],
    lastSeq: 0,
    config: DEFAULT_THRESHOLDS,
    offset: 0,
    conn: 'connecting',
    lastServerAt: 0,
    drones: { t: 0, simConnected: true, list: [] },
    selectedDrone: null,
    tab: window.matchMedia('(max-width: 800px)').matches ? 'map' : 'drone',
    rtt: 0,
    liteManual: null,
    lite: false,
    video: { stop: null, droneId: null, info: { state: 'connecting', lastFrameAt: null } },
    ended: false,
    geoWatch: null,
    geoOn: false,
    myLoc: null,
    lastLocSent: 0,
    pendingUrgent: new Set(),
    shown: new Set(),
    joinedOnce: false,
    chatTo: { type: 'all', ids: [] },
    activityFilter: 'default',
  };
  const now = () => Date.now() + S.offset;
  const nameOf = (id) => S.state.participants[id]?.name || 'Someone';
  const me = () => S.state.participants[S.you];
  const iAmOwner = () => !!me()?.isOwner;
  const viewerOnline = () => S.conn === 'online' && Date.now() - S.lastServerAt < S.config.serverSilentMs;
  const ctx = (extra = {}) => ({ now: now(), thresholds: S.config, viewerOnline: viewerOnline(), ...extra });
  const key = (k) => `ir.${token}.${k}`;

  // ---------------------------------------------------------------- layout
  const layout = h(
    'div',
    { class: 'room', testid: 'room' },
    h(
      'header',
      { class: 'top' },
      h('div', { class: 'title' }, logoMark(26), h('b', { testid: 'incident-name' }, '…'), h('span', { class: 'pill', testid: 'incident-status' }, '…'), h('span', { class: 'timer', testid: 'incident-timer', title: 'Time since the incident started' }, '00:00')),
      h(
        'div',
        { class: 'top-right' },
        h('span', { class: 'pill conn', testid: 'conn-badge', 'aria-live': 'polite' }, 'connecting'),
        h('span', { class: 'pill', testid: 'people-count' }, '0 online'),
        h('button', { testid: 'btn-invite', onclick: () => openInvite() }, 'Invite'),
        h('button', { testid: 'btn-catchup', onclick: () => openBriefing() }, 'Catch up'),
        h('button', { class: 'danger', testid: 'btn-end', hidden: true, onclick: () => confirmEnd() }, 'End incident'),
        h('button', { testid: 'btn-leave', onclick: () => leave() }, 'Leave'),
      ),
    ),
    h('div', { class: 'banner', testid: 'banner', hidden: true }),
    h(
      'div',
      { class: 'body' },
      h('section', { class: 'mapcol' }, h('div', { id: 'map', testid: 'map' }), h('div', { class: 'map-tools', testid: 'map-tools' }), h('div', { class: 'draw-bar', testid: 'draw-bar', hidden: true })),
      h('aside', { class: 'side' }, h('div', { class: 'panels' })),
    ),
    h('nav', { class: 'tabs', role: 'tablist' }),
  );
  root.replaceChildren(layout);
  const el = {
    name: $('[data-testid=incident-name]', layout),
    status: $('[data-testid=incident-status]', layout),
    timer: $('[data-testid=incident-timer]', layout),
    conn: $('[data-testid=conn-badge]', layout),
    count: $('[data-testid=people-count]', layout),
    end: $('[data-testid=btn-end]', layout),
    banner: $('[data-testid=banner]', layout),
    tools: $('.map-tools', layout),
    drawBar: $('.draw-bar', layout),
    panels: $('.panels', layout),
    tabs: $('.tabs', layout),
  };

  const TABS = [
    ['map', 'Map'],
    ['drone', 'Drones'],
    ['chat', 'Messages'],
    ['people', 'People'],
    ['log', 'Activity'],
  ];
  for (const [id, label] of TABS) {
    el.tabs.append(
      h('button', { class: `tab tab-${id}`, role: 'tab', testid: `tab-${id}`, dataset: { tab: id }, onclick: () => setTab(id) }, label, h('i', { class: 'badge', testid: `badge-${id}`, hidden: true })),
    );
  }

  const panel = {};
  for (const id of ['drone', 'chat', 'people', 'log']) {
    panel[id] = h('section', { class: `panel panel-${id}`, testid: `panel-${id}`, role: 'tabpanel' });
    el.panels.append(panel[id]);
  }

  const mv = new MapView($('#map', layout), {
    onPick: (p) => onPick(p),
    onMapClick: () => undefined,
  });

  // ---------------------------------------------------------------- socket
  const socket = io('/incident', { reconnection: true, reconnectionDelay: 400, reconnectionDelayMax: 2500 });
  window.__incidentSocket = socket;

  socket.on('connect', () => doJoin());
  socket.on('disconnect', () => setConn('offline'));
  socket.on('connect_error', () => setConn('offline'));
  socket.on('event', (ev) => {
    S.lastServerAt = Date.now();
    applyEvent(ev);
  });
  socket.on('loc', (d) => {
    S.lastServerAt = Date.now();
    reduce(S.state, { seq: S.state.seq, ts: d.ts, type: 'participant.location', actor: d.id, data: d });
    renderMap();
  });
  socket.on('drones', (msg) => {
    S.lastServerAt = Date.now();
    S.offset = msg.t - Date.now();
    S.drones = { t: msg.t, simConnected: msg.simConnected, list: msg.drones };
    if (!S.selectedDrone && msg.drones.length) S.selectedDrone = msg.drones[0].id;
    // the list of drones changed (first data, drone added or removed): rebuild the picker
    const ids = msg.drones.map((d) => d.id).join(',');
    if (ids !== S.droneIds && S.joinedOnce) {
      S.droneIds = ids;
      renderDrone();
    }
    renderLive();
  });

  function setConn(c) {
    if (S.conn === c) return;
    S.conn = c;
    renderLive();
  }

  function emit(type, payload) {
    return new Promise((resolve) => {
      if (!socket.connected) return resolve({ ok: false, error: 'offline' });
      socket.timeout(8000).emit(type, payload, (err, res) => resolve(err ? { ok: false, error: 'timeout' } : res));
    });
  }

  function doJoin() {
    const payload = { token, name: session.name, role: session.role, resumeKey: S.resumeKey, ownerKey };
    socket.emit('join', payload, (res) => {
      if (!res || !res.ok) {
        if (res?.error === 'incident_closed') return showEnded();
        setConn('offline');
        el.banner.hidden = false;
        el.banner.textContent = `Could not join: ${res?.error || 'no answer'}`;
        return;
      }
      S.you = res.participantId;
      S.resumeKey = res.resumeKey;
      sessionStorage.setItem(key('session'), JSON.stringify({ name: session.name, role: session.role, resumeKey: res.resumeKey }));
      S.config = res.config;
      S.offset = res.serverNow - Date.now();
      S.lastServerAt = Date.now();
      loadSnapshot(res.events);
      S.conn = 'online';
      if (!S.joinedOnce) {
        S.joinedOnce = true;
        firstJoin();
      }
      renderAll();
      sendMode();
    });
  }

  function loadSnapshot(events) {
    if (bugsActive.has('reconnect-duplicates') && S.joinedOnce) {
      // BUG: keeps what it had and appends the snapshot on top of it
      for (const ev of events) {
        S.events.push(ev);
        reduce(S.state, ev);
      }
    } else {
      S.state = emptyState();
      S.events = [];
      for (const ev of events) {
        S.events.push(ev);
        reduce(S.state, ev);
      }
    }
    S.lastSeq = events.length ? events[events.length - 1].seq : 0;
    ackDelivered();
  }

  function applyEvent(ev) {
    if (ev.seq <= S.lastSeq) return;
    if (ev.seq !== S.lastSeq + 1) {
      // missed something: ask for a fresh snapshot
      return doJoin();
    }
    S.lastSeq = ev.seq;
    S.events.push(ev);
    reduce(S.state, ev);
    onLiveEvent(ev);
    renderAll();
  }

  function onLiveEvent(ev) {
    const d = ev.data || {};
    switch (ev.type) {
      case 'incident.ended':
        showEnded();
        break;
      case 'message.sent': {
        const m = d.message;
        if (m.from !== S.you && (m.recipients || []).includes(S.you)) {
          emit('message:ack', { id: m.id, kind: 'delivered' });
          if (m.urgent) showUrgent(m);
          else if (S.tab !== 'chat') bump('chat');
        }
        break;
      }
      case 'marker.added':
      case 'marker.replaced':
        if (ev.actor !== S.you) {
          toast(describe(ev, nameOf).text, 'info');
          if (S.tab !== 'map' && matchMobile()) bump('map');
        }
        break;
      case 'participant.joined':
        if (d.participant.id !== S.you) toast(`${d.participant.name} joined`, 'info', 3000);
        break;
      case 'participant.left':
        if (d.id !== S.you) toast(`${nameOf(d.id)} left`, 'warn', 4000);
        break;
      case 'request.created':
        if (me()?.role === 'drone_operator' && ev.actor !== S.you) {
          toast(`Drone request from ${nameOf(ev.actor)}: ${d.request.text}`, 'warn', 8000);
          bump('drone');
        }
        break;
      case 'drone.alert':
        toast(describe(ev, nameOf).text, d.level === 'error' ? 'error' : 'warn', 7000);
        break;
      case 'share.added':
        if (ev.actor !== S.you && S.tab !== 'chat') bump('chat');
        break;
      default:
        break;
    }
  }

  const matchMobile = () => window.matchMedia('(max-width: 800px)').matches;
  function bump(tab) {
    const b = $(`[data-testid=badge-${tab}]`, el.tabs);
    if (b) {
      b.hidden = false;
      b.textContent = String((Number(b.textContent) || 0) + 1);
    }
  }

  function ackDelivered() {
    for (const m of Object.values(S.state.messages)) {
      if (m.from !== S.you && (m.recipients || []).includes(S.you) && !m.delivered[S.you]) emit('message:ack', { id: m.id, kind: 'delivered' });
      if (m.urgent && m.from !== S.you && (m.recipients || []).includes(S.you) && !m.acked[S.you] && m.text && S.joinedOnce) showUrgent(m);
    }
  }

  function firstJoin() {
    const age = Date.now() - (S.state.incident?.startedAt || Date.now());
    if (!iAmOwner() && age > 30000) openBriefing();
    startGeolocation(true);
    startHeartbeat();
    const inc = S.state.incident;
    const c = inc?.location || inc?.site;
    if (c) mv.map.setView([c.lat, c.lng], 17);
  }

  function startHeartbeat() {
    setInterval(() => {
      if (!socket.connected) return;
      const t0 = Date.now();
      socket.timeout(5000).emit('hb', null, (err, res) => {
        if (err || !res) return;
        S.lastServerAt = Date.now();
        S.offset = res.serverNow - Date.now();
        const rtt = Date.now() - t0;
        S.rtt = S.rtt ? S.rtt * 0.6 + rtt * 0.4 : rtt;
        sendMode();
      });
    }, 2000);
  }

  function liteWanted() {
    if (S.liteManual !== null) return S.liteManual;
    const c = navigator.connection;
    return S.rtt > LITE_RTT_MS || !!c?.saveData || ['slow-2g', '2g'].includes(c?.effectiveType);
  }
  function sendMode() {
    const lite = liteWanted();
    if (lite !== S.lite) {
      S.lite = lite;
      emit('mode', { lite });
      renderLive();
    }
  }

  // ---------------------------------------------------------------- geolocation (people on the ground)
  function startGeolocation(auto) {
    if (S.geoWatch !== null || !navigator.geolocation) return;
    const begin = () => {
      S.geoOn = true;
      S.geoWatch = navigator.geolocation.watchPosition(
        (pos) => {
          S.myLoc = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
          sendLocation();
          renderLive();
        },
        () => {
          S.geoOn = false;
          renderLive();
        },
        { enableHighAccuracy: true, maximumAge: 2000 },
      );
      setInterval(() => S.myLoc && Date.now() - S.lastLocSent > 8000 && sendLocation(), 4000);
    };
    if (!auto) return begin();
    navigator.permissions?.query({ name: 'geolocation' }).then((p) => p.state === 'granted' && begin()).catch(() => undefined);
  }
  function sendLocation() {
    if (!S.myLoc || !socket.connected) return;
    const wait = 1500 - (Date.now() - S.lastLocSent);
    if (wait > 0) {
      // do not drop the newest position: send it as soon as the pause is over
      if (!S.locTimer) S.locTimer = setTimeout(() => ((S.locTimer = null), sendLocation()), wait);
      return;
    }
    S.lastLocSent = Date.now();
    socket.emit('location', S.myLoc, () => undefined);
  }

  // ---------------------------------------------------------------- derived data
  function droneInfo(d) {
    const gp = d.attrs.global_position;
    const hb = d.attrs.heartbeat;
    const sourceOnline = S.drones.simConnected && hb?.payload?.connected !== false;
    const c = ctx({ sourceOnline });
    const pos = gp?.payload?.position;
    const posState = telemetryState(gp, c);
    const periodic = ['heartbeat', 'global_position', 'attitude', 'battery', 'flight_status'].filter((a) => d.attrs[a]);
    const states = periodic.map((a) => telemetryState(d.attrs[a], c));
    const overall = !gp ? (c.viewerOnline ? 'unavailable' : 'disconnected') : worst([posState, ...states]);
    const v = d.attrs.video?.payload;
    return {
      id: d.id,
      name: d.name,
      lat: pos?.latitude,
      lng: pos?.longitude,
      posState,
      overall,
      yaw: d.attrs.attitude?.payload?.yaw,
      battery: d.attrs.battery?.payload?.percent,
      flight: d.attrs.flight_status?.payload?.flight_status,
      videoUrl: v?.enabled ? v.url : null,
      sourceOnline,
      c,
      raw: d,
    };
  }

  // ---------------------------------------------------------------- rendering
  function renderAll() {
    renderHeader();
    renderMap();
    renderChat();
    renderPeople();
    renderLog();
    renderDrone();
  }

  function renderLive() {
    renderHeader();
    renderMap();
    renderDroneLive();
    renderPeopleLive();
    updateVideo();
  }
  setInterval(() => !S.ended && renderLive(), 1000);

  function renderHeader() {
    const inc = S.state.incident;
    if (!inc) return;
    el.name.textContent = inc.name;
    el.status.textContent = inc.status === 'active' ? 'ACTIVE' : 'ENDED';
    el.status.className = `pill ${inc.status === 'active' ? 'ok' : 'bad'}`;
    el.timer.textContent = fmtDuration((inc.endedAt || now()) - inc.startedAt);
    const online = Object.values(S.state.participants).filter((p) => p.status === 'online').length;
    el.count.textContent = `${online} online`;
    el.end.hidden = !iAmOwner() || inc.status !== 'active';
    const online2 = viewerOnline();
    el.conn.textContent = S.conn === 'online' ? (online2 ? (S.lite ? 'connected · data saver' : 'connected') : 'connection lost') : S.conn === 'connecting' ? 'connecting' : 'reconnecting…';
    el.conn.dataset.state = online2 ? 'online' : 'offline';
    el.conn.className = `pill conn ${online2 ? 'ok' : 'bad'}`;
    el.banner.hidden = online2 && !(!S.drones.simConnected);
    if (!online2) {
      el.banner.hidden = false;
      el.banner.textContent = 'You are offline. What you see is the last known information and may be out of date. It will update on its own when the connection returns.';
      el.banner.className = 'banner bad';
    } else if (!S.drones.simConnected) {
      el.banner.hidden = false;
      el.banner.textContent = 'The drone data source is disconnected. Drone positions and video are the last known values.';
      el.banner.className = 'banner warn';
    }
    for (const t of TABS) $(`[data-tab=${t[0]}]`, el.tabs).classList.toggle('active', S.tab === t[0]);
    layout.dataset.tab = S.tab;
  }

  function renderMap() {
    const inc = S.state.incident;
    if (!inc) return;
    mv.syncIncident(inc.location);
    const c = ctx();
    // drones
    const dr = S.drones.list.map(droneInfo).filter((d) => typeof d.lat === 'number');
    mv.syncDrones(dr.map((d) => ({ id: d.id, name: d.name, lat: d.lat, lng: d.lng, yaw: d.yaw, state: d.posState, flight: d.flight })), S.selectedDrone);
    // people
    const people = Object.values(S.state.participants)
      .filter((p) => p.location && p.status !== 'left')
      .map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        lat: p.location.lat,
        lng: p.location.lng,
        me: p.id === S.you,
        state: locationState(p, c),
        stationaryFor: p.movedAt && c.now - p.movedAt > S.config.stationaryMs && c.viewerOnline ? c.now - p.movedAt : 0,
      }));
    mv.syncPeople(people);
    // markers
    const swap = bugsActive.has('marker-latlng-swap');
    const items = Object.values(S.state.markers)
      .filter((m) => m.status === 'active')
      .map((m) => ({
        id: m.id,
        kind: m.kind,
        shape: m.shape,
        label: m.label,
        coords: swap && m.by !== S.you && m.shape !== 'point' ? m.coords.map(([a, b]) => [b, a]) : m.coords,
      }));
    mv.syncMarkers(items);
    mv.syncShares(
      Object.values(S.state.shares)
        .filter((s) => s.ref && s.ref.lat !== undefined)
        .map((s) => ({ id: s.id, lat: s.ref.lat, lng: s.ref.lng })),
    );
  }

  // ---- Drone panel
  const droneUI = {};
  function buildDronePanel() {
    const p = panel.drone;
    droneUI.chips = h('div', { class: 'chips', testid: 'drone-chips' });
    droneUI.videoWrap = h('div', { class: 'video-wrap', testid: 'video-wrap' });
    droneUI.video = h('video', { testid: 'video-player', autoplay: true, muted: true, playsinline: true });
    droneUI.video.muted = true;
    droneUI.videoLabel = h('div', { class: 'video-label', testid: 'video-label' }, '—');
    droneUI.videoState = h('div', { class: 'video-state', testid: 'video-state' });
    droneUI.videoNote = h('div', { class: 'video-note', testid: 'video-note' });
    droneUI.videoWrap.append(droneUI.video, droneUI.videoLabel, droneUI.videoState, droneUI.videoNote);
    droneUI.summary = h('div', { class: 'drone-summary', testid: 'drone-summary' });
    droneUI.warnings = h('div', { class: 'warnings', testid: 'drone-warnings' });
    droneUI.actions = h(
      'div',
      { class: 'row' },
      h('button', { testid: 'btn-drone-focus', onclick: () => focusDrone() }, 'Show on map'),
      h('button', { testid: 'btn-drone-capture', onclick: () => captureFrame() }, 'Share this view'),
      h('button', { testid: 'btn-lite', onclick: () => ((S.liteManual = !liteWanted()), sendMode(), renderLive()) }, 'Data saver'),
    );
    droneUI.table = h('div', { class: 'telemetry', testid: 'telemetry-table' });
    droneUI.requests = h('div', { class: 'requests', testid: 'requests' });
    droneUI.askForm = buildAskForm();
    p.append(droneUI.chips, droneUI.videoWrap, droneUI.summary, droneUI.warnings, droneUI.actions, droneUI.askForm, droneUI.requests, h('h4', {}, 'Everything this drone reports'), droneUI.table);
  }

  function buildAskForm() {
    const kind = h('select', { testid: 'ask-kind', 'aria-label': 'What do you need' }, h('option', { value: 'look' }, 'Look at a place'), h('option', { value: 'follow' }, 'Stay on me / my team'), h('option', { value: 'show' }, 'Show something again'), h('option', { value: 'other' }, 'Something else'));
    const drone = h('select', { testid: 'ask-drone', 'aria-label': 'Which drone' }, h('option', { value: '' }, 'Any drone'));
    const target = h('select', { testid: 'ask-target', 'aria-label': 'Where' });
    const text = h('input', { testid: 'ask-text', placeholder: 'e.g. Can you look behind building C?', maxlength: 300, 'aria-label': 'Request text' });
    const send = h('button', { class: 'primary', testid: 'ask-send', type: 'submit' }, 'Ask the drone team');
    const form = h('form', { class: 'ask', testid: 'ask-form', onsubmit: async (e) => {
      e.preventDefault();
      if (!text.value.trim()) return;
      const ref = refFrom(target.value);
      const res = await emit('request:create', { kind: kind.value, text: text.value, droneId: drone.value || null, ref: ref || (kind.value === 'follow' ? refFrom('me') : null) });
      if (res.ok) {
        text.value = '';
        toast('Request sent to the drone team', 'ok');
      } else toast(`Could not send: ${res.error}`, 'error');
    } },
      h('div', { class: 'row' }, kind, drone), h('div', { class: 'row' }, target), h('div', { class: 'row' }, text, send));
    form.refresh = () => {
      const keep = [drone.value, target.value];
      drone.replaceChildren(h('option', { value: '' }, 'Any drone'), ...S.drones.list.map((d) => h('option', { value: d.id }, d.name)));
      target.replaceChildren(...attachOptions());
      drone.value = keep[0] || '';
      if ([...target.options].some((o) => o.value === keep[1])) target.value = keep[1];
    };
    return h('details', { class: 'ask-wrap', open: true }, h('summary', {}, 'Ask the drone team'), form);
  }

  function attachOptions() {
    const opts = [h('option', { value: '' }, 'No place'), h('option', { value: 'center' }, 'Centre of the map'), h('option', { value: 'me' }, 'My location')];
    for (const m of Object.values(S.state.markers).filter((x) => x.status === 'active')) opts.push(h('option', { value: `marker:${m.id}` }, `${(MARKER_KINDS[m.kind] || {}).icon || ''} ${m.label || MARKER_KINDS[m.kind]?.label || 'marker'}`));
    for (const d of S.drones.list) opts.push(h('option', { value: `drone:${d.id}` }, `Drone: ${d.name}`));
    return opts;
  }

  function refFrom(v) {
    if (!v) return null;
    if (v === 'center') {
      const c = mv.center();
      return { kind: 'point', lat: c.lat, lng: c.lng, label: 'Map point' };
    }
    if (v === 'me') return S.myLoc ? { kind: 'point', lat: S.myLoc.lat, lng: S.myLoc.lng, label: 'My location' } : null;
    if (v.startsWith('marker:')) {
      const m = S.state.markers[v.slice(7)];
      if (!m) return null;
      return { kind: 'marker', id: m.id, lat: m.coords[0][0], lng: m.coords[0][1], label: m.label || m.kind };
    }
    if (v.startsWith('drone:')) {
      const d = S.drones.list.map(droneInfo).find((x) => x.id === v.slice(6));
      if (!d || typeof d.lat !== 'number') return null;
      return { kind: 'drone', id: d.id, lat: d.lat, lng: d.lng, heading: d.yaw, battery: d.battery, label: d.name };
    }
    return null;
  }

  function renderDrone() {
    if (!droneUI.chips) buildDronePanel();
    droneUI.chips.replaceChildren(
      ...S.drones.list.map((d) =>
        h('button', { class: `chip-btn ${d.id === S.selectedDrone ? 'active' : ''}`, testid: `drone-chip-${d.id}`, 'aria-pressed': d.id === S.selectedDrone, onclick: () => selectDrone(d.id) }, d.name),
      ),
    );
    if (!S.drones.list.length) droneUI.chips.append(h('span', { class: 'muted' }, 'No drones connected to this incident'));
    droneUI.askForm.querySelector('form').refresh();
    renderRequests();
    renderDroneLive();
  }

  function selectedInfo() {
    const d = S.drones.list.find((x) => x.id === S.selectedDrone);
    return d ? droneInfo(d) : null;
  }

  function selectDrone(id) {
    S.selectedDrone = id;
    renderDrone();
    renderMap();
    updateVideo();
  }

  function renderDroneLive() {
    if (!droneUI.chips) return;
    const d = selectedInfo();
    if (!d) {
      droneUI.summary.replaceChildren(h('span', { class: 'muted' }, 'Waiting for drone data…'));
      droneUI.table.replaceChildren();
      droneUI.warnings.replaceChildren();
      return;
    }
    // chips carry freshness at a glance
    for (const x of S.drones.list) {
      const info = droneInfo(x);
      const b = $(`[data-testid=drone-chip-${x.id}]`, droneUI.chips);
      if (b) b.dataset.state = info.overall;
    }
    const posAgo = d.raw.attrs.global_position ? fmtAgo(d.c.now - d.raw.attrs.global_position.updatedAt) : null;
    droneUI.summary.replaceChildren(
      h('div', { class: 'row between' }, h('b', { testid: 'drone-name' }, d.name), freshChip(d.overall, d.overall === 'live' ? '' : posAgo || '', 'drone-overall')),
      h(
        'div',
        { class: 'kv' },
        h('span', {}, 'Flight'), h('b', { testid: 'drone-flight' }, d.flight || '—'),
        h('span', {}, 'Battery'), h('b', { testid: 'drone-battery' }, typeof d.battery === 'number' ? `${Math.round(d.battery)}%` : '—'),
        h('span', {}, 'Camera'), h('b', { testid: 'drone-heading' }, typeof d.yaw === 'number' ? `${Math.round(d.yaw)}° ${bearingToCompass(d.yaw)}` : '—'),
        h('span', {}, 'Position'), h('b', { testid: 'drone-position', dataset: { lat: d.lat ?? '', lng: d.lng ?? '' } }, typeof d.lat === 'number' ? `${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}` : '—'),
      ),
    );
    // warnings
    const w = [];
    if (!d.c.viewerOnline) w.push(['bad', 'You are offline. Values below are the last ones received.']);
    else if (!d.sourceOnline) w.push(['bad', 'This drone\u2019s data source is disconnected. Last known values are shown.']);
    if (typeof d.battery === 'number' && d.battery <= 20) w.push(['warn', `Battery low (${Math.round(d.battery)}%). The drone will return to its dock soon and this view will disappear.`]);
    if (d.flight === 'landing') w.push(['warn', 'The drone is landing. Its view is about to end.']);
    if (d.posState === 'stale') w.push(['bad', 'Position is stale. Do not rely on where the drone appears to be.']);
    const alerts = S.events.filter((e) => e.type === 'drone.alert' && e.data.id === d.id && now() - e.ts < 120000).slice(-3);
    for (const a of alerts) w.push([a.data.level === 'error' ? 'bad' : 'warn', a.data.message]);
    droneUI.warnings.replaceChildren(...w.map(([lvl, t]) => h('div', { class: `warning ${lvl}`, testid: 'drone-warning' }, t)));
    // generic telemetry table: shows whatever fields exist
    const rows = [];
    for (const attr of Object.keys(d.raw.attrs).sort()) {
      const e = d.raw.attrs[attr];
      const eventBased = attr === 'alerts' || attr === 'video';
      const st = eventBased ? (d.c.viewerOnline ? (d.sourceOnline ? 'live' : 'disconnected') : 'disconnected') : telemetryState(e, d.c);
      rows.push(
        h('div', { class: 'attr-head', testid: `telemetry-group-${attr}` }, h('b', {}, attr), freshChip(st, st === 'live' ? '' : fmtAgo(d.c.now - e.updatedAt), `telemetry-state-${attr}`), h('span', { class: 'muted' }, `${fmtAgo(d.c.now - e.updatedAt)} ago`)),
      );
      for (const [path, v] of flatten(e.payload).slice(0, 24)) {
        rows.push(h('div', { class: 'attr-row', testid: `telemetry-${attr}-${path}` }, h('span', {}, path), h('b', {}, fmtValue(v))));
      }
    }
    droneUI.table.replaceChildren(...rows);
  }

  // ---- video
  function updateVideo() {
    if (!droneUI.chips) return;
    const d = selectedInfo();
    if (!d) return;
    const lite = S.lite;
    const url = lite ? null : d.videoUrl;
    droneUI.videoLabel.textContent = `Video · ${d.name}`;
    droneUI.video.dataset.drone = bugsActive.has('video-switch-mismatch') && S.video.droneId ? S.video.droneId : d.id;
    if (!url || S.video.droneId !== d.id || S.video.url !== url) {
      const keep = bugsActive.has('video-switch-mismatch') && S.video.stop && url && S.video.droneId && S.video.droneId !== d.id;
      if (!keep) {
        S.video.stop?.();
        S.video.stop = null;
        S.video.url = null;
        S.video.droneId = d.id;
        S.video.info = { state: 'connecting', lastFrameAt: null };
        if (url) {
          S.video.url = url;
          S.video.stop = playWhep(url, droneUI.video, (info) => (S.video.info = info));
        }
      }
    }
    const reconnecting = S.video.info.state === 'reconnecting';
    const st = videoState({ enabled: !!url, lastFrameAt: S.video.info.lastFrameAt, reconnecting }, d.c);
    droneUI.videoState.replaceChildren(freshChip(st, st === 'stale' && S.video.info.lastFrameAt ? fmtAgo(Date.now() - S.video.info.lastFrameAt) : '', 'video-chip'));
    droneUI.videoState.dataset.state = st;
    droneUI.videoWrap.dataset.state = st;
    droneUI.videoNote.textContent = lite ? 'Data saver is on: video paused to keep positions and messages flowing.' : !d.videoUrl ? 'No video from this drone.' : st === 'stale' ? 'Picture is frozen. What you see is not current.' : st === 'disconnected' ? 'Connection lost. This is the last picture received.' : '';
    droneUI.video.classList.toggle('frozen', st === 'stale' || st === 'disconnected');
  }

  function focusDrone() {
    const d = selectedInfo();
    if (d && typeof d.lat === 'number') {
      setTab('map');
      mv.flyTo(d.lat, d.lng, 18);
    }
  }

  async function captureFrame() {
    const d = selectedInfo();
    const v = droneUI.video;
    if (!d || !v.videoWidth) return toast('No video picture to share yet', 'warn');
    const c = document.createElement('canvas');
    const scale = Math.min(1, 960 / v.videoWidth);
    c.width = v.videoWidth * scale;
    c.height = v.videoHeight * scale;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const st = videoState({ enabled: true, lastFrameAt: S.video.info.lastFrameAt, reconnecting: S.video.info.state === 'reconnecting' }, d.c);
    const res = await emit('share:add', {
      image: c.toDataURL('image/jpeg', 0.7),
      text: `${d.name} view (${st})`,
      source: 'drone-frame',
      capturedAt: S.video.info.lastFrameAt ? S.video.info.lastFrameAt + S.offset : now(),
      ref: typeof d.lat === 'number' ? { kind: 'drone', id: d.id, lat: d.lat, lng: d.lng, heading: d.yaw, battery: d.battery, label: d.name } : null,
    });
    toast(res.ok ? 'Shared with everyone' : `Could not share: ${res.error}`, res.ok ? 'ok' : 'error');
  }

  // ---- requests
  function renderRequests() {
    if (!droneUI.requests) return;
    const reqs = Object.values(S.state.requests).sort((a, b) => b.ts - a.ts).slice(0, 8);
    const operator = me()?.role === 'drone_operator' || iAmOwner();
    droneUI.requests.replaceChildren(
      ...(reqs.length ? [h('h4', {}, 'Requests to the drone team')] : []),
      ...reqs.map((r) =>
        h(
          'div',
          { class: `request status-${r.status}`, testid: 'request', dataset: { id: r.id, status: r.status } },
          h('div', {}, h('b', {}, nameOf(r.by)), ` · ${fmtClock(r.ts)} · `, h('span', { class: 'chip' }, r.status.toUpperCase()), r.droneId ? ` · ${S.drones.list.find((x) => x.id === r.droneId)?.name || r.droneId}` : ' · any drone'),
          h('div', { testid: 'request-text' }, r.text),
          r.ref && r.ref.lat !== undefined ? h('button', { class: 'link', onclick: () => showOnMap(r.ref) }, `📍 ${r.ref.label || 'show on map'}`) : null,
          operator && (r.status === 'open' || r.status === 'ack')
            ? h('div', { class: 'row' }, r.status === 'open' ? h('button', { testid: 'request-ack', onclick: () => emit('request:update', { id: r.id, status: 'ack' }) }, 'On it') : null, h('button', { testid: 'request-done', onclick: () => emit('request:update', { id: r.id, status: 'done' }) }, 'Done'), h('button', { onclick: () => emit('request:update', { id: r.id, status: 'declined' }) }, 'Can\u2019t'))
            : null,
        ),
      ),
    );
  }

  // ---- Chat panel
  const chatUI = {};
  function buildChatPanel() {
    const p = panel.chat;
    chatUI.list = h('div', { class: 'chat-list', testid: 'chat-list', 'aria-live': 'polite' });
    chatUI.to = h('select', { testid: 'chat-to', 'aria-label': 'Send to', onchange: () => onToChange() });
    chatUI.group = h('div', { class: 'group-picker', hidden: true, testid: 'chat-group' });
    chatUI.attach = h('select', { testid: 'chat-attach', 'aria-label': 'Point at a place' });
    chatUI.text = h('input', { testid: 'chat-input', placeholder: 'Message…', maxlength: 500, autocomplete: 'off', 'aria-label': 'Message' });
    chatUI.urgent = h('input', { type: 'checkbox', testid: 'chat-urgent', id: 'urgent-cb' });
    chatUI.send = h('button', { class: 'primary send', testid: 'chat-send', type: 'submit' }, 'Send');
    chatUI.photo = h('input', { type: 'file', accept: 'image/*', capture: 'environment', testid: 'share-file', hidden: true, onchange: (e) => onPhoto(e) });
    chatUI.form = h(
      'form',
      { class: 'compose', testid: 'chat-form', onsubmit: (e) => (e.preventDefault(), sendChat()) },
      h('div', { class: 'row' }, h('label', {}, 'To ', chatUI.to), h('label', {}, 'Point at ', chatUI.attach)),
      chatUI.group,
      h('div', { class: 'row nowrap' }, chatUI.text, chatUI.send),
      h('div', { class: 'row' }, h('label', { class: 'check' }, chatUI.urgent, ' Urgent (needs a tap to confirm)'), h('button', { type: 'button', testid: 'btn-share-photo', onclick: () => chatUI.photo.click() }, '📷 Share what I see'), chatUI.photo),
    );
    p.append(chatUI.list, chatUI.form);
  }

  function refreshComposeOptions() {
    if (!chatUI.to) return;
    const keepTo = chatUI.to.value;
    const keepAt = chatUI.attach.value;
    chatUI.to.replaceChildren(
      h('option', { value: 'all' }, 'Everyone'),
      ...Object.values(S.state.participants).filter((p) => p.id !== S.you && p.status !== 'left').map((p) => h('option', { value: `p:${p.id}` }, p.name)),
      h('option', { value: 'group' }, 'A group of people…'),
    );
    if ([...chatUI.to.options].some((o) => o.value === keepTo)) chatUI.to.value = keepTo;
    chatUI.attach.replaceChildren(...attachOptions());
    if ([...chatUI.attach.options].some((o) => o.value === keepAt)) chatUI.attach.value = keepAt;
    const groupChecks = Object.values(S.state.participants).filter((p) => p.id !== S.you && p.status !== 'left');
    const checked = new Set([...chatUI.group.querySelectorAll('input:checked')].map((i) => i.value));
    chatUI.group.replaceChildren(...groupChecks.map((p) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: p.id, checked: checked.has(p.id), testid: `group-${p.id}` }), ` ${p.name}`)));
  }

  function onToChange() {
    chatUI.group.hidden = chatUI.to.value !== 'group';
  }

  async function sendChat() {
    const text = chatUI.text.value.trim();
    if (!text) return;
    let to = { type: 'all', ids: [] };
    const v = chatUI.to.value;
    if (v.startsWith('p:')) to = { type: 'direct', ids: [v.slice(2)] };
    else if (v === 'group') {
      const ids = [...chatUI.group.querySelectorAll('input:checked')].map((i) => i.value);
      if (!ids.length) return toast('Pick at least one person', 'warn');
      to = { type: 'group', ids };
    }
    const res = await emit('message:send', { text, to, urgent: chatUI.urgent.checked, ref: refFrom(chatUI.attach.value) });
    if (!res.ok) return toast(`Message not sent: ${res.error}`, 'error');
    chatUI.text.value = '';
    chatUI.urgent.checked = false;
    chatUI.attach.value = '';
  }

  async function onPhoto(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const dataUrl = await downscale(file);
    const at = S.myLoc || mv.center();
    const res = await emit('share:add', { image: dataUrl, text: chatUI.text.value.trim(), source: 'upload', ref: { kind: 'point', lat: at.lat, lng: at.lng, label: S.myLoc ? 'Where I was' : 'Map point' } });
    if (res.ok) chatUI.text.value = '';
    toast(res.ok ? 'Shared with everyone' : `Could not share: ${res.error}`, res.ok ? 'ok' : 'error');
  }

  function downscale(file) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1024 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = img.width * scale;
        c.height = img.height * scale;
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.7));
      };
      img.src = URL.createObjectURL(file);
    });
  }

  function showOnMap(ref) {
    if (!ref || ref.lat === undefined) return;
    setTab('map');
    mv.flyTo(ref.lat, ref.lng, 18);
    mv.flash(ref.lat, ref.lng);
  }

  function renderChat() {
    if (!chatUI.list) buildChatPanel();
    refreshComposeOptions();
    const items = [];
    for (const ev of S.events) {
      if (ev.type === 'message.sent') {
        const m = ev.data.message;
        if (m.private && !m.text) continue;
        const live = S.state.messages[m.id] || m;
        items.push(messageNode(ev, m, live));
      } else if (ev.type === 'share.added') items.push(shareNode(ev, ev.data.share));
    }
    chatUI.list.replaceChildren(...items);
    if (S.tab === 'chat') {
      chatUI.list.scrollTop = chatUI.list.scrollHeight;
      for (const m of Object.values(S.state.messages)) {
        if (m.from !== S.you && !m.urgent && (m.recipients || []).includes(S.you) && !m.acked[S.you] && m.text) emit('message:ack', { id: m.id, kind: 'acked' });
      }
    }
  }

  function messageNode(ev, m, live) {
    const mine = m.from === S.you;
    const total = (m.recipients || []).length;
    const delivered = Object.keys(live.delivered || {}).length;
    const acked = Object.keys(live.acked || {}).length;
    const toText = m.to.type === 'all' ? 'everyone' : mine ? (m.recipients || []).map(nameOf).join(', ') : 'you' + (m.recipients.length > 1 ? ` + ${m.recipients.length - 1}` : '');
    const needsAck = m.urgent && !mine && (m.recipients || []).includes(S.you) && !live.acked?.[S.you];
    return h(
      'div',
      { class: `msg ${mine ? 'mine' : ''} ${m.urgent ? 'urgent' : ''} ${m.to.type !== 'all' ? 'private' : ''}`, testid: 'msg', dataset: { id: m.id, seq: ev.seq } },
      h('div', { class: 'meta' }, h('b', { testid: 'msg-from' }, nameOf(m.from)), h('span', { class: 'role', style: `color:${ROLE_COLORS[S.state.participants[m.from]?.role] || '#94a3b8'}` }, ` ${ROLES[S.state.participants[m.from]?.role] || ''}`), ` · ${fmtClock(m.ts)} · to ${toText}`, m.urgent ? h('span', { class: 'chip urgent' }, 'URGENT') : null),
      h('div', { class: 'text', testid: 'msg-text' }, m.text),
      m.ref && m.ref.lat !== undefined ? h('button', { class: 'link', testid: 'msg-ref', onclick: () => showOnMap(m.ref) }, `📍 ${m.ref.label || m.ref.kind}`) : null,
      mine ? h('div', { class: 'receipts', testid: 'msg-receipts' }, `Delivered ${delivered}/${total}${m.urgent || acked ? ` · Confirmed ${acked}/${total}` : ''}`) : null,
      needsAck ? h('button', { class: 'primary', testid: 'msg-ack', onclick: () => emit('message:ack', { id: m.id, kind: 'acked' }) }, 'Got it') : null,
    );
  }

  function shareNode(ev, s) {
    const age = s.capturedAt ? fmtAgo(now() - s.capturedAt) : '';
    return h(
      'div',
      { class: 'msg share', testid: 'share', dataset: { id: s.id, seq: ev.seq } },
      h('div', { class: 'meta' }, h('b', {}, nameOf(s.by)), ` · ${fmtClock(s.ts)} · shared ${s.source === 'drone-frame' ? 'a drone view' : s.hasImage ? 'a photo' : 'a note'}`),
      s.hasImage ? h('img', { src: `/api/incidents/${S.state.incident.id}/media/${s.id}?t=${encodeURIComponent(token)}`, loading: 'lazy', alt: s.text || 'shared photo', testid: 'share-image' }) : null,
      s.text ? h('div', { class: 'text' }, s.text) : null,
      h('div', { class: 'muted' }, `captured ${age} ago`, s.ref?.heading !== undefined ? ` · camera facing ${Math.round(s.ref.heading)}° ${bearingToCompass(s.ref.heading)}` : ''),
      s.ref && s.ref.lat !== undefined ? h('button', { class: 'link', onclick: () => showOnMap(s.ref) }, `📍 ${s.ref.label || 'show on map'}`) : null,
    );
  }

  function showUrgent(m) {
    if (S.shown.has(m.id)) return;
    S.shown.add(m.id);
    navigator.vibrate?.([300, 120, 300]);
    const body = h(
      'div',
      { class: 'urgent-box', testid: 'urgent-modal', role: 'alertdialog', 'aria-label': 'Urgent message' },
      h('div', { class: 'u-from' }, `URGENT from ${nameOf(m.from)}`),
      h('div', { class: 'u-text', testid: 'urgent-text' }, m.text),
      m.ref && m.ref.lat !== undefined ? h('button', { class: 'link', onclick: () => showOnMap(m.ref) }, `📍 ${m.ref.label || 'show on map'}`) : null,
      h('button', { class: 'primary big', testid: 'urgent-ack', onclick: async () => {
        await emit('message:ack', { id: m.id, kind: 'acked' });
        modal.close();
      } }, 'GOT IT'),
    );
    modal.open(body, { dismissable: false });
  }

  // ---- People panel
  const peopleUI = {};
  function renderPeople() {
    if (!peopleUI.list) {
      peopleUI.list = h('div', { class: 'people', testid: 'people-list' });
      peopleUI.geo = h('button', { class: 'primary', testid: 'btn-share-location', onclick: () => startGeolocation(false) }, 'Share my location');
      peopleUI.count = h('div', { class: 'muted', testid: 'roster-count' });
      panel.people.append(peopleUI.geo, peopleUI.count, peopleUI.list);
    }
    const order = { online: 0, offline: 1, left: 2 };
    const people = Object.values(S.state.participants).sort((a, b) => (a.id === S.you ? -1 : b.id === S.you ? 1 : order[a.status] - order[b.status] || a.joinedAt - b.joinedAt));
    peopleUI.list.replaceChildren(...people.map((p) => personRow(p)));
    renderPeopleLive();
  }
  function renderPeopleLive() {
    if (!peopleUI.list) return;
    const c = ctx();
    peopleUI.geo.hidden = S.geoOn;
    const counts = { online: 0, offline: 0, left: 0 };
    for (const p of Object.values(S.state.participants)) counts[p.status]++;
    peopleUI.count.textContent = `${counts.online} online · ${counts.offline} disconnected · ${counts.left} left`;
    for (const row of peopleUI.list.children) {
      const p = S.state.participants[row.dataset.id];
      if (!p) continue;
      const st = $('.p-state', row);
      const loc = $('.p-loc', row);
      const connected = p.status === 'online' ? 'online' : p.status === 'offline' ? `disconnected ${fmtAgo(c.now - p.lastSeenAt)} ago` : `left ${fmtAgo(c.now - (p.leftAt || p.lastSeenAt))} ago`;
      st.textContent = connected;
      st.dataset.status = p.status;
      st.className = `p-state chip ${p.status === 'online' ? 'fresh-live' : p.status === 'offline' ? 'fresh-disconnected' : 'fresh-unavailable'}`;
      const ls = locationState(p, c);
      loc.replaceChildren(
        ...[p.location ? freshChip(ls, ls === 'live' ? '' : fmtAgo(c.now - p.locationAt), `person-loc-${p.id}`) : h('span', { class: 'muted' }, 'no location'),
        p.movedAt && c.now - p.movedAt > S.config.stationaryMs && p.status === 'online' ? h('span', { class: 'chip warn', testid: `person-still-${p.id}` }, `not moving ${fmtAgo(c.now - p.movedAt)}`) : null].filter(Boolean),
      );
    }
  }
  function personRow(p) {
    const you = p.id === S.you;
    return h(
      'div',
      { class: 'person', testid: `person-row-${p.id}`, dataset: { id: p.id, name: p.name, status: p.status } },
      h('span', { class: 'dot', style: `background:${ROLE_COLORS[p.role] || '#94a3b8'}` }),
      h('div', { class: 'p-main' }, h('b', { testid: 'person-name' }, p.name + (you ? ' (you)' : '')), h('span', { class: 'muted' }, ` ${ROLES[p.role] || ''}${p.isOwner ? ' · owner' : ''}`), h('div', { class: 'row' }, h('span', { class: 'p-state chip' }), h('span', { class: 'p-loc' }))),
      h(
        'div',
        { class: 'p-actions' },
        !you && p.status !== 'left' ? h('button', { testid: `btn-msg-${p.id}`, onclick: () => ((chatUI.to ? (refreshComposeOptions(), (chatUI.to.value = `p:${p.id}`)) : 0), setTab('chat'), chatUI.text?.focus()) }, 'Message') : null,
        p.location && p.status !== 'left' ? h('button', { onclick: () => showOnMap({ lat: p.location.lat, lng: p.location.lng }) }, 'Locate') : null,
        iAmOwner() && !you && p.status !== 'left' ? h('button', { testid: `btn-owner-${p.id}`, onclick: () => handover(p) }, 'Hand over') : null,
      ),
    );
  }

  async function handover(p) {
    if (!confirm(`Hand over the incident to ${p.name}? They will become the owner.`)) return;
    const res = await emit('owner:transfer', { to: p.id });
    toast(res.ok ? `${p.name} is now the owner` : `Could not hand over: ${res.error}`, res.ok ? 'ok' : 'error');
  }

  // ---- Activity panel
  const logUI = {};
  function renderLog() {
    if (!logUI.list) {
      logUI.filter = h('select', { testid: 'log-filter', 'aria-label': 'Filter activity', onchange: () => ((S.activityFilter = logUI.filter.value), renderLog()) }, h('option', { value: 'default' }, 'Key activity'), h('option', { value: 'all' }, 'Everything'), ...Object.entries(CATEGORIES).map(([k, v]) => h('option', { value: k }, v)));
      logUI.list = h('div', { class: 'log', testid: 'activity-list' });
      panel.log.append(logUI.filter, logUI.list);
    }
    const noisy = new Set(['receipt', 'location']);
    const rows = S.events
      .map((ev) => ({ ev, d: describe(ev, nameOf, S.state) }))
      .filter(({ d, ev }) => (S.activityFilter === 'all' ? true : S.activityFilter === 'default' ? !noisy.has(d.cat) && ev.type !== 'drone.sample' : d.cat === S.activityFilter))
      .slice(-300)
      .reverse();
    logUI.list.replaceChildren(
      ...rows.map(({ ev, d }) =>
        h('div', { class: `log-row cat-${d.cat}`, testid: 'activity-row', dataset: { seq: ev.seq, type: ev.type } }, h('span', { class: 'time' }, fmtClock(ev.ts)), h('span', { class: 'ic' }, d.icon), h('span', { class: 'tx' }, d.text), d.at ? h('button', { class: 'link', onclick: () => showOnMap(d.at) }, '📍') : null),
      ),
    );
  }

  // ---------------------------------------------------------------- map tools & drawing
  function buildTools() {
    const btn = (id, label, fn) => h('button', { class: 'tool', testid: `tool-${id}`, onclick: fn, 'aria-label': label, title: label }, label);
    el.tools.append(
      btn('pin', '📍 Pin', () => beginDraw('point')),
      btn('line', '〰 Line', () => beginDraw('line')),
      btn('area', '⬠ Area', () => beginDraw('area')),
      btn('fit', '⤢ Fit all', () => mv.fitAll()),
      btn('me', '◎ Me', () => S.myLoc && mv.flyTo(S.myLoc.lat, S.myLoc.lng)),
    );
  }
  buildTools();

  let drawReplace = null;
  function beginDraw(shape, replaces = null) {
    drawReplace = replaces;
    el.drawBar.hidden = false;
    setTab('map');
    const label = shape === 'point' ? 'Tap the map to place the pin' : shape === 'line' ? 'Tap the map to add points to the line' : 'Tap the map to outline the area';
    const count = h('span', { testid: 'draw-count' }, '0 points');
    el.drawBar.replaceChildren(
      h('span', { class: 'draw-hint', testid: 'draw-hint' }, label),
      count,
      shape !== 'point' ? h('button', { testid: 'draw-undo', onclick: () => mv.undoVertex() }, 'Undo') : null,
      shape !== 'point' ? h('button', { class: 'primary', testid: 'draw-done', onclick: () => (mv.finishDraw() || toast('Add more points first', 'warn')) }, 'Done') : null,
      h('button', { testid: 'draw-cancel', onclick: () => ((el.drawBar.hidden = true), mv.cancelDraw()) }, 'Cancel'),
    );
    mv.startDraw(
      shape,
      (pts) => {
        el.drawBar.hidden = true;
        openMarkerForm(shape, pts);
      },
    );
    mv.draw.onChange = (n) => (count.textContent = `${n} point${n === 1 ? '' : 's'}`);
  }

  function openMarkerForm(shape, pts) {
    const kinds = shape === 'point' ? ['hazard', 'staging', 'person', 'poi', 'nogo'] : shape === 'line' ? ['nogo', 'hazard', 'poi'] : ['nogo', 'search', 'hazard', 'staging'];
    const kind = h('select', { testid: 'marker-kind', 'aria-label': 'Type' }, ...kinds.map((k) => h('option', { value: k }, `${MARKER_KINDS[k].icon} ${MARKER_KINDS[k].label}`)));
    const label = h('input', { testid: 'marker-label', placeholder: shape === 'area' ? 'e.g. No-go zone north' : 'Name (e.g. Tank 3)', maxlength: 60, 'aria-label': 'Name' });
    const note = h('input', { testid: 'marker-note', placeholder: 'Details (optional)', maxlength: 300, 'aria-label': 'Details' });
    const assigned = h('input', { testid: 'marker-assigned', placeholder: 'Assigned to (optional)', maxlength: 60, 'aria-label': 'Assigned to' });
    const active = Object.values(S.state.markers).filter((m) => m.status === 'active');
    const replaces = h('select', { testid: 'marker-replaces', 'aria-label': 'Replaces' }, h('option', { value: '' }, 'New (replaces nothing)'), ...active.map((m) => h('option', { value: m.id }, `Replace: ${MARKER_KINDS[m.kind]?.label} ${m.label || ''}`)));
    if (drawReplace) replaces.value = drawReplace;
    const body = h(
      'form',
      { class: 'sheet-form', testid: 'marker-form', onsubmit: async (e) => {
        e.preventDefault();
        const res = await emit('marker:add', { kind: kind.value, shape, coords: pts, label: label.value, note: note.value, assignedTo: assigned.value, replaces: replaces.value || undefined });
        if (!res.ok) return toast(`Could not save: ${res.error}`, 'error');
        modal.close();
      } },
      h('h3', {}, shape === 'point' ? 'Mark this place' : shape === 'line' ? 'Mark this line' : 'Mark this area'),
      h('label', {}, 'Type', kind), h('label', {}, 'Name', label), h('label', {}, 'Details', note), h('label', {}, 'Assigned to', assigned), h('label', {}, 'Replaces', replaces),
      h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit', testid: 'marker-save' }, 'Share with everyone'), h('button', { type: 'button', onclick: () => modal.close() }, 'Cancel')),
    );
    modal.open(body);
    label.focus();
  }

  function onPick(p) {
    if (p.type === 'drone') {
      selectDrone(p.id);
      return setTab('drone');
    }
    if (p.type === 'person') {
      const per = S.state.participants[p.id];
      if (!per) return;
      const c = ctx();
      return modal.open(
        h('div', { class: 'sheet' }, h('h3', {}, per.name), h('div', {}, `${ROLES[per.role] || ''} · ${per.status}`), freshChip(locationState(per, c), fmtAgo(c.now - (per.locationAt || c.now)), 'sheet-fresh'), h('div', { class: 'row' }, p.id !== S.you ? h('button', { onclick: () => (modal.close(), (refreshComposeOptions(), (chatUI.to.value = `p:${p.id}`)), setTab('chat')) }, 'Message') : null, h('button', { onclick: () => modal.close() }, 'Close'))),
      );
    }
    if (p.type === 'marker') {
      const m = S.state.markers[p.id];
      if (!m) return;
      const k = MARKER_KINDS[m.kind] || MARKER_KINDS.poi;
      return modal.open(
        h(
          'div',
          { class: 'sheet', testid: 'marker-sheet' },
          h('h3', {}, `${k.icon} ${m.label || k.label}`),
          h('div', { class: 'muted' }, `${k.label} · by ${nameOf(m.by)} at ${fmtClock(m.at)}${m.assignedTo ? ` · for ${m.assignedTo}` : ''}`),
          m.note ? h('p', {}, m.note) : null,
          m.replaces ? h('div', { class: 'muted' }, 'This replaced an earlier version.') : null,
          h(
            'div',
            { class: 'row' },
            h('button', { testid: 'marker-discuss', onclick: () => (modal.close(), setTab('chat'), refreshComposeOptions(), (chatUI.attach.value = `marker:${m.id}`), chatUI.text.focus()) }, 'Talk about this'),
            h('button', { testid: 'marker-redraw', onclick: () => (modal.close(), beginDraw(m.shape, m.id)) }, 'Redraw'),
            h('button', { class: 'danger', testid: 'marker-remove', onclick: async () => (await emit('marker:remove', { id: m.id }), modal.close()) }, 'Remove'),
            h('button', { onclick: () => modal.close() }, 'Close'),
          ),
        ),
      );
    }
    if (p.type === 'share') {
      const s = S.state.shares[p.id];
      if (s) modal.open(h('div', { class: 'sheet' }, shareNode({ seq: 0 }, s), h('button', { onclick: () => modal.close() }, 'Close')));
    }
  }

  // ---------------------------------------------------------------- modal
  const modalRoot = h('div', { class: 'modal-root', hidden: true });
  document.body.append(modalRoot);
  const modal = {
    open(node, { dismissable = true } = {}) {
      modalRoot.replaceChildren(h('div', { class: 'modal-bg', onclick: (e) => dismissable && e.target === e.currentTarget && modal.close() }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, node)));
      modalRoot.hidden = false;
    },
    close() {
      modalRoot.hidden = true;
      modalRoot.replaceChildren();
    },
  };

  function openInvite() {
    const url = `${location.origin}/app/i/${token}`;
    modal.open(
      h(
        'div',
        { class: 'sheet', testid: 'invite-sheet' },
        h('h3', {}, 'Invite people'),
        h('p', { class: 'muted' }, 'Anyone with this link can join this incident only. No account or install. Send it by SMS, WhatsApp, radio dispatch or any channel.'),
        h('input', { readonly: true, value: url, testid: 'invite-url', onfocus: (e) => e.target.select(), 'aria-label': 'Invite link' }),
        h('div', { class: 'row' }, h('button', { class: 'primary', testid: 'invite-copy', onclick: async () => (await navigator.clipboard?.writeText(url).catch(() => undefined), toast('Link copied', 'ok')) }, 'Copy link'), navigator.share ? h('button', { onclick: () => navigator.share({ title: S.state.incident.name, url }).catch(() => undefined) }, 'Share…') : null, h('button', { onclick: () => modal.close() }, 'Close')),
      ),
    );
  }

  function openBriefing() {
    const b = briefing(S.state, now());
    if (!b) return;
    const list = (title, items, fmt) => (items.length ? h('div', {}, h('b', {}, title), h('ul', {}, ...items.map((i) => h('li', {}, fmt(i))))) : null);
    modal.open(
      h(
        'div',
        { class: 'sheet briefing', testid: 'briefing' },
        h('h3', {}, `Situation: ${b.name}`),
        h('p', { testid: 'briefing-summary' }, `Running for ${fmtDuration(b.runningMs)}. ${b.online} of ${b.total} people are here (${b.roles.map((r) => ROLES[r]).join(', ') || 'none'}).`),
        list('No-go areas', b.nogo, (m) => `${m.label || 'No-go'} (set by ${nameOf(m.by)} at ${fmtClock(m.at)})`),
        list('Staging', b.staging, (m) => m.label || 'Staging point'),
        list('Hazards and people', b.hazards, (m) => `${MARKER_KINDS[m.kind].label}: ${m.label || ''}`),
        list('Open requests to drone team', b.open, (r) => `${nameOf(r.by)}: ${r.text}`),
        list('Recent urgent messages', b.urgent, (m) => `${nameOf(m.from)}: ${m.text}`),
        list('Drones', b.drones, (d) => `${d.name || d.id}: ${d.status || 'unknown'}${typeof d.battery === 'number' ? `, battery ${Math.round(d.battery)}%` : ''}`),
        !b.simConnected ? h('p', { class: 'warning bad' }, 'Drone data source is currently disconnected.') : null,
        h('div', { class: 'row' }, h('button', { class: 'primary', testid: 'briefing-close', onclick: () => modal.close() }, 'Got it'), h('button', { onclick: () => (modal.close(), setTab('log')) }, 'See full activity')),
      ),
    );
  }

  function confirmEnd() {
    modal.open(
      h(
        'div',
        { class: 'sheet', testid: 'end-confirm' },
        h('h3', {}, 'End this incident?'),
        h('p', {}, 'Live access stops for everyone right away. The record is kept and can no longer be changed.'),
        h('div', { class: 'row' }, h('button', { class: 'danger', testid: 'end-confirm-yes', onclick: async () => (modal.close(), await emit('incident:end', {})) }, 'End incident'), h('button', { onclick: () => modal.close() }, 'Keep going')),
      ),
    );
  }

  async function leave() {
    if (!confirm('Leave this incident? Others will see that you left.')) return;
    await emit('leave', {});
    sessionStorage.removeItem(key('session'));
    socket.disconnect();
    S.ended = true;
    root.replaceChildren(h('div', { class: 'center-card', testid: 'left-screen' }, h('h2', {}, 'You left the incident'), h('p', { class: 'muted' }, 'You can rejoin with the same link while the incident is active.'), h('a', { class: 'btn', href: location.href }, 'Rejoin')));
  }

  function showEnded() {
    if (S.ended) return;
    S.ended = true;
    const owner = ownerKey;
    const incId = S.state.incident?.id;
    stopAll();
    sessionStorage.removeItem(key('session'));
    modal.close();
    root.replaceChildren(
      h(
        'div',
        { class: 'center-card', testid: 'ended-screen' },
        h('h2', {}, 'This incident has ended'),
        h('p', { class: 'muted' }, 'Live access has been removed. You can no longer see anything from this incident.'),
        owner && incId ? h('a', { class: 'btn primary', testid: 'open-review', href: `/app/review/${incId}#key=${encodeURIComponent(owner)}` }, 'Open the record') : null,
      ),
    );
  }

  function stopAll() {
    S.video.stop?.();
    if (S.geoWatch !== null) navigator.geolocation.clearWatch(S.geoWatch);
    socket.disconnect();
  }

  function setTab(t) {
    S.tab = t;
    const b = $(`[data-testid=badge-${t}]`, el.tabs);
    if (b) {
      b.hidden = true;
      b.textContent = '';
    }
    if (t === 'map') mv.invalidate();
    renderHeader();
    if (t === 'chat') renderChat();
  }

  window.addEventListener('online', () => socket.connected || socket.connect());
  buildDronePanel();
  buildChatPanel();
  renderPeople();
  renderLog();
  renderHeader();
  window.__room = { S, mv, socket };
  return { S, mv, socket };
}
