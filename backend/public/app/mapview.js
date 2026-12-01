import { MARKER_KINDS, ROLE_COLORS, destination } from './util.js';

/* global L */

const TILE_STREET = { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap', maxZoom: 19 };
const TILE_SAT = {
  url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  attribution: 'Esri World Imagery',
  maxZoom: 19,
};

function setAttrs(el, attrs) {
  if (!el) return;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
}

/** Everything that draws on the map. It only draws what it is told; it holds no incident logic. */
export class MapView {
  constructor(el, { center, zoom = 17, onMapClick, onPick } = {}) {
    this.onPick = onPick || (() => undefined);
    this.map = L.map(el, { zoomControl: true, attributionControl: true }).setView(center || [18.5613, 73.6944], zoom);
    const street = L.tileLayer(TILE_STREET.url, TILE_STREET);
    const sat = L.tileLayer(TILE_SAT.url, TILE_SAT);
    street.addTo(this.map);
    L.control.layers({ Street: street, Satellite: sat }, {}, { position: 'topright', collapsed: true }).addTo(this.map);
    this.drones = new Map();
    this.fovs = new Map();
    this.tracks = new Map();
    this.trackPts = new Map();
    this.people = new Map();
    this.markers = new Map();
    this.shares = new Map();
    this.incidentMarker = null;
    this.flashLayer = null;
    this.draw = null;
    this.map.on('click', (e) => {
      if (this.draw) return this.addVertex(e.latlng);
      onMapClick?.(e.latlng);
    });
    // expose for tests and debugging: the DOM is the contract, this is only a convenience
    el.__map = this.map;
  }

  center() {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }

  flyTo(lat, lng, zoom) {
    this.map.flyTo([lat, lng], zoom || Math.max(this.map.getZoom(), 17), { duration: 0.6 });
  }

  flash(lat, lng) {
    this.flashLayer?.remove();
    const icon = L.divIcon({ className: 'flash-wrap', html: '<div class="flash" data-testid="map-flash"></div>', iconSize: [60, 60], iconAnchor: [30, 30] });
    this.flashLayer = L.marker([lat, lng], { icon, interactive: false, keyboard: false }).addTo(this.map);
    setTimeout(() => this.flashLayer?.remove(), 2500);
  }

  fitAll() {
    const pts = [];
    for (const m of this.drones.values()) pts.push(m.getLatLng());
    for (const m of this.people.values()) pts.push(m.getLatLng());
    if (this.incidentMarker) pts.push(this.incidentMarker.getLatLng());
    if (pts.length) this.map.fitBounds(L.latLngBounds(pts).pad(0.3), { maxZoom: 18 });
  }

  invalidate() {
    setTimeout(() => this.map.invalidateSize(), 50);
  }

  // ---------- incident location ----------
  syncIncident(loc) {
    if (!loc) {
      this.incidentMarker?.remove();
      this.incidentMarker = null;
      return;
    }
    const icon = L.divIcon({
      className: 'inc-wrap',
      html: `<div class="inc-pin" data-testid="incident-marker" data-lat="${loc.lat}" data-lng="${loc.lng}">🔥<span>${loc.label || 'Incident'}</span></div>`,
      iconSize: [0, 0],
    });
    if (this.incidentMarker) {
      this.incidentMarker.setLatLng([loc.lat, loc.lng]).setIcon(icon);
    } else {
      this.incidentMarker = L.marker([loc.lat, loc.lng], { icon, zIndexOffset: 500 }).addTo(this.map);
    }
  }

  // ---------- drones ----------
  /** items: [{id,name,lat,lng,yaw,state,flight}] */
  syncDrones(items, selectedId) {
    const seen = new Set();
    for (const d of items) {
      seen.add(d.id);
      const html =
        `<div class="drone-pin fresh-${d.state} ${d.id === selectedId ? 'selected' : ''}" data-testid="drone-marker-${d.id}" data-lat="${d.lat}" data-lng="${d.lng}" data-fresh="${d.state}">` +
        `<svg viewBox="0 0 24 24" width="28" height="28" style="transform:rotate(${d.yaw || 0}deg)"><path d="M12 2 L20 21 L12 17 L4 21 Z" fill="currentColor" stroke="#0008" stroke-width="1"/></svg>` +
        `<span>${d.name}</span></div>`;
      const icon = L.divIcon({ className: 'drone-wrap', html, iconSize: [0, 0] });
      let m = this.drones.get(d.id);
      if (!m) {
        m = L.marker([d.lat, d.lng], { icon, zIndexOffset: 900 }).addTo(this.map);
        m.on('click', () => this.onPick({ type: 'drone', id: d.id }));
        this.drones.set(d.id, m);
      } else {
        m.setLatLng([d.lat, d.lng]).setIcon(icon);
      }
      // where is it looking: a cone in the direction of the camera
      if (typeof d.yaw === 'number' && d.flight !== 'standby') {
        const pts = [[d.lat, d.lng]];
        for (let a = -25; a <= 25; a += 10) pts.push(destination(d.lat, d.lng, d.yaw + a, 90));
        let fov = this.fovs.get(d.id);
        const style = { color: '#38bdf8', weight: 1, fillOpacity: d.state === 'live' ? 0.18 : 0.06, dashArray: d.state === 'live' ? null : '4 4', interactive: false };
        if (!fov) {
          fov = L.polygon(pts, style).addTo(this.map);
          this.fovs.set(d.id, fov);
        } else fov.setLatLngs(pts).setStyle(style);
        setAttrs(fov.getElement(), { 'data-testid': `drone-fov-${d.id}`, 'data-yaw': d.yaw });
      } else {
        this.fovs.get(d.id)?.remove();
        this.fovs.delete(d.id);
      }
      // short trail
      const trail = this.trackPts.get(d.id) || [];
      const last = trail[trail.length - 1];
      if (!last || last[0] !== d.lat || last[1] !== d.lng) trail.push([d.lat, d.lng]);
      if (trail.length > 80) trail.shift();
      this.trackPts.set(d.id, trail);
      let line = this.tracks.get(d.id);
      if (!line) {
        line = L.polyline(trail, { color: '#38bdf8', weight: 2, opacity: 0.6, interactive: false }).addTo(this.map);
        this.tracks.set(d.id, line);
      } else line.setLatLngs(trail);
    }
    for (const id of [...this.drones.keys()]) {
      if (seen.has(id)) continue;
      this.drones.get(id).remove();
      this.drones.delete(id);
      this.fovs.get(id)?.remove();
      this.fovs.delete(id);
      this.tracks.get(id)?.remove();
      this.tracks.delete(id);
    }
  }

  // ---------- people ----------
  /** items: [{id,name,role,lat,lng,state,me,stationaryFor}] */
  syncPeople(items) {
    const seen = new Set();
    for (const p of items) {
      seen.add(p.id);
      const color = ROLE_COLORS[p.role] || '#94a3b8';
      const html =
        `<div class="person-pin fresh-${p.state} ${p.me ? 'me' : ''}" style="--c:${color}" data-testid="person-marker-${p.id}" data-name="${p.name.replace(/"/g, '')}" data-lat="${p.lat}" data-lng="${p.lng}" data-fresh="${p.state}">` +
        `<b>${(p.name[0] || '?').toUpperCase()}</b><span>${p.name.replace(/</g, '&lt;')}${p.stationaryFor ? ' · not moving' : ''}</span></div>`;
      const icon = L.divIcon({ className: 'person-wrap', html, iconSize: [0, 0] });
      let m = this.people.get(p.id);
      if (!m) {
        m = L.marker([p.lat, p.lng], { icon, zIndexOffset: 800 }).addTo(this.map);
        m.on('click', () => this.onPick({ type: 'person', id: p.id }));
        this.people.set(p.id, m);
      } else m.setLatLng([p.lat, p.lng]).setIcon(icon);
    }
    for (const id of [...this.people.keys()]) {
      if (!seen.has(id)) {
        this.people.get(id).remove();
        this.people.delete(id);
      }
    }
  }

  // ---------- drawn markers ----------
  /** items: [{id,kind,shape,coords,label,note,status,faded}] */
  syncMarkers(items) {
    const seen = new Set();
    for (const mk of items) {
      seen.add(mk.id);
      const k = MARKER_KINDS[mk.kind] || MARKER_KINDS.poi;
      const sig = JSON.stringify([mk.coords, mk.kind, mk.label, mk.faded]);
      const existing = this.markers.get(mk.id);
      if (existing && existing.sig === sig) continue;
      existing?.layer.remove();
      let layer;
      const label = `${k.icon} ${mk.label || k.label}`;
      if (mk.shape === 'point') {
        const html = `<div class="mk-pin ${mk.faded ? 'faded' : ''}" style="--c:${k.color}" data-testid="marker-${mk.id}" data-kind="${mk.kind}" data-lat="${mk.coords[0][0]}" data-lng="${mk.coords[0][1]}" data-coords='${JSON.stringify(mk.coords)}'>${k.icon}<span>${(mk.label || k.label).replace(/</g, '&lt;')}</span></div>`;
        layer = L.marker(mk.coords[0], { icon: L.divIcon({ className: 'mk-wrap', html, iconSize: [0, 0] }), zIndexOffset: 700 }).addTo(this.map);
      } else {
        const style = {
          color: k.color,
          weight: mk.shape === 'line' ? 5 : 3,
          dashArray: mk.faded ? '2 8' : mk.kind === 'nogo' ? '10 6' : null,
          fillColor: k.color,
          fillOpacity: mk.faded ? 0.03 : mk.kind === 'nogo' ? 0.28 : 0.2,
          opacity: mk.faded ? 0.4 : 1,
        };
        layer = (mk.shape === 'line' ? L.polyline(mk.coords, style) : L.polygon(mk.coords, style)).addTo(this.map);
        layer.bindTooltip(label, { permanent: true, direction: 'center', className: 'mk-tip' });
        setAttrs(layer.getElement(), { 'data-testid': `marker-${mk.id}`, 'data-kind': mk.kind, 'data-shape': mk.shape, 'data-coords': JSON.stringify(mk.coords) });
      }
      layer.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        // while drawing, a tap on an existing shape still places a point
        if (this.draw) this.addVertex(e.latlng);
        else this.onPick({ type: 'marker', id: mk.id });
      });
      this.markers.set(mk.id, { layer, sig });
    }
    for (const [id, v] of [...this.markers]) {
      if (!seen.has(id)) {
        v.layer.remove();
        this.markers.delete(id);
      }
    }
  }

  // ---------- shared photos ----------
  syncShares(items) {
    const seen = new Set();
    for (const s of items) {
      seen.add(s.id);
      if (this.shares.has(s.id)) continue;
      const html = `<div class="share-pin" data-testid="share-marker-${s.id}" data-lat="${s.lat}" data-lng="${s.lng}">📷</div>`;
      const m = L.marker([s.lat, s.lng], { icon: L.divIcon({ className: 'share-wrap', html, iconSize: [0, 0] }), zIndexOffset: 600 }).addTo(this.map);
      m.on('click', () => this.onPick({ type: 'share', id: s.id }));
      this.shares.set(s.id, m);
    }
    for (const [id, m] of [...this.shares]) {
      if (!seen.has(id)) {
        m.remove();
        this.shares.delete(id);
      }
    }
  }

  // ---------- drawing ----------
  startDraw(shape, onDone, onChange) {
    this.cancelDraw();
    this.draw = { shape, pts: [], layer: null, dots: [], onDone, onChange };
    this.map.getContainer().classList.add('drawing');
    if (shape === 'point') return;
  }

  addVertex(latlng) {
    const d = this.draw;
    if (!d) return;
    d.pts.push([latlng.lat, latlng.lng]);
    d.dots.push(L.circleMarker(latlng, { radius: 6, color: '#fff', fillColor: '#f97316', fillOpacity: 1, weight: 2, interactive: false }).addTo(this.map));
    d.layer?.remove();
    if (d.shape === 'line' && d.pts.length > 1) d.layer = L.polyline(d.pts, { color: '#f97316', dashArray: '6 6' }).addTo(this.map);
    if (d.shape === 'area' && d.pts.length > 2) d.layer = L.polygon(d.pts, { color: '#f97316', dashArray: '6 6' }).addTo(this.map);
    if (d.shape === 'point') this.finishDraw();
    else d.onChange?.(d.pts.length);
  }

  undoVertex() {
    const d = this.draw;
    if (!d || !d.pts.length) return;
    d.pts.pop();
    d.dots.pop()?.remove();
    d.layer?.remove();
    d.layer = null;
    if (d.shape === 'line' && d.pts.length > 1) d.layer = L.polyline(d.pts, { color: '#f97316', dashArray: '6 6' }).addTo(this.map);
    if (d.shape === 'area' && d.pts.length > 2) d.layer = L.polygon(d.pts, { color: '#f97316', dashArray: '6 6' }).addTo(this.map);
    d.onChange?.(d.pts.length);
  }

  drawCount() {
    return this.draw?.pts.length || 0;
  }

  finishDraw() {
    const d = this.draw;
    if (!d) return null;
    const need = d.shape === 'point' ? 1 : d.shape === 'line' ? 2 : 3;
    if (d.pts.length < need) return null;
    const pts = d.pts.slice();
    const cb = d.onDone;
    this.cancelDraw();
    cb?.(pts);
    return pts;
  }

  cancelDraw() {
    const d = this.draw;
    if (!d) return;
    d.layer?.remove();
    d.dots.forEach((x) => x.remove());
    this.draw = null;
    this.map.getContainer().classList.remove('drawing');
  }
}
