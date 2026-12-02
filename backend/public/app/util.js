export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'testid') node.setAttribute('data-testid', v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

export function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function fmtClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export const ROLES = {
  drone_operator: 'Drone operator',
  site: 'Site staff',
  fire: 'Fire',
  police: 'Police',
  medical: 'Medical',
  utility: 'Utility / hazmat',
  management: 'Management',
  other: 'Other',
};

export const ROLE_COLORS = {
  drone_operator: '#38bdf8',
  site: '#a3e635',
  fire: '#f97316',
  police: '#6366f1',
  medical: '#f43f5e',
  utility: '#eab308',
  management: '#a78bfa',
  other: '#94a3b8',
};

export const MARKER_KINDS = {
  nogo: { label: 'No-go', color: '#ef4444', icon: '⛔' },
  hazard: { label: 'Hazard', color: '#f59e0b', icon: '⚠' },
  staging: { label: 'Staging', color: '#22c55e', icon: '🅿' },
  person: { label: 'Person', color: '#ec4899', icon: '🧍' },
  search: { label: 'Search section', color: '#06b6d4', icon: '🔍' },
  poi: { label: 'Point of interest', color: '#e2e8f0', icon: '📍' },
};

let toastHost = null;
export function toast(text, level = 'info', ms = 5000) {
  if (!toastHost) {
    toastHost = h('div', { class: 'toasts', 'aria-live': 'polite', testid: 'toasts' });
    document.body.append(toastHost);
  }
  const t = h('div', { class: `toast toast-${level}`, testid: 'toast', role: 'status' }, text);
  toastHost.append(t);
  setTimeout(() => t.remove(), ms);
}

export function bearingToCompass(deg) {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return names[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

export function destination(lat, lng, bearingDeg, meters) {
  const R = 6371000;
  const br = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lng * Math.PI) / 180;
  const d = meters / R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
  const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [(p2 * 180) / Math.PI, (l2 * 180) / Math.PI];
}

/** Flatten any payload into [path, value] rows so unknown telemetry fields still show up. */
export function flatten(obj, prefix = '', out = []) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj !== 'object') {
    out.push([prefix, obj]);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

export function fmtValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(Math.abs(v) < 1 ? 4 : 2);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}

/** The brand mark: a radar ring with a drone dot. */
export function logoMark(size = 28) {
  const span = document.createElement('span');
  span.className = 'logo';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = `<svg viewBox="0 0 32 32" width="${size}" height="${size}"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#38bdf8"/><stop offset="1" stop-color="#6366f1"/></linearGradient></defs><circle cx="16" cy="16" r="14" fill="none" stroke="url(#lg)" stroke-width="2.4"/><circle cx="16" cy="16" r="8" fill="none" stroke="url(#lg)" stroke-width="2" opacity=".7"/><path d="M16 16 L26 8" stroke="url(#lg)" stroke-width="2.4" stroke-linecap="round"/><circle cx="16" cy="16" r="3" fill="url(#lg)"/></svg>`;
  return span;
}
