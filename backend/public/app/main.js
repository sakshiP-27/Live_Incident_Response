import { bugsActive } from './freshness.js';
import { mountRoom } from './room.js';
import { mountReview } from './review.js';
import { h, ROLES } from './util.js';

const root = document.getElementById('root');

async function loadBugs() {
  try {
    const r = await fetch('/api/bugs');
    const { active } = await r.json();
    bugsActive.clear();
    for (const b of active) bugsActive.add(b);
    for (const b of active) document.body.classList.add(`bug-${b}`);
  } catch {
    /* no bug list: run clean */
  }
}

function route() {
  const path = location.pathname.replace(/\/+$/, '');
  let m = path.match(/^\/app\/i\/([^/]+)$/);
  if (m) return joinPage(decodeURIComponent(m[1]));
  m = path.match(/^\/app\/review\/([^/]+)$/);
  if (m) return reviewPage(decodeURIComponent(m[1]));
  return landing();
}

// ------------------------------------------------------------------ start an incident
function landing() {
  const name = h('input', { testid: 'start-name', placeholder: 'e.g. Warehouse 4 fire', required: true, maxlength: 80, 'aria-label': 'Incident name' });
  const owner = h('input', { testid: 'start-owner', placeholder: 'Your name', required: true, maxlength: 40, 'aria-label': 'Your name' });
  const lat = h('input', { testid: 'start-lat', type: 'number', step: 'any', value: '18.5613', 'aria-label': 'Incident latitude' });
  const lng = h('input', { testid: 'start-lng', type: 'number', step: 'any', value: '73.6944', 'aria-label': 'Incident longitude' });
  const label = h('input', { testid: 'start-label', placeholder: 'Place label (e.g. Warehouse 4)', maxlength: 60, 'aria-label': 'Place label' });
  const err = h('div', { class: 'error', testid: 'start-error', role: 'alert' });
  const btn = h('button', { class: 'primary big', type: 'submit', testid: 'start-submit' }, 'Start incident');
  const form = h(
    'form',
    { class: 'card', testid: 'start-form', onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      err.textContent = '';
      try {
        const res = await fetch('/api/incidents', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: name.value, location: { lat: Number(lat.value), lng: Number(lng.value), label: label.value }, site: { lat: Number(lat.value), lng: Number(lng.value) } }),
        });
        if (!res.ok) throw new Error(`failed (${res.status})`);
        const inc = await res.json();
        localStorage.setItem(`ir.owner.${inc.joinToken}`, inc.ownerKey);
        sessionStorage.setItem(`ir.${inc.joinToken}.session`, JSON.stringify({ name: owner.value, role: 'drone_operator' }));
        history.pushState({}, '', `/app/i/${inc.joinToken}`);
        route();
      } catch (ex) {
        err.textContent = `Could not start the incident: ${ex.message}`;
        btn.disabled = false;
      }
    } },
    h('h1', {}, 'Live Incident Response'),
    h('p', { class: 'muted' }, 'Start a shared live space for an emergency. You get a link. Anyone you send it to can join in seconds, with no account and nothing to install.'),
    h('label', {}, 'Incident name', name),
    h('label', {}, 'Your name', owner),
    h('details', {}, h('summary', {}, 'Incident location'), h('div', { class: 'row' }, h('label', {}, 'Latitude', lat), h('label', {}, 'Longitude', lng)), h('label', {}, 'Label', label)),
    err,
    btn,
  );
  root.replaceChildren(h('main', { class: 'landing' }, form));
}

// ------------------------------------------------------------------ join
async function joinPage(token) {
  const stored = sessionStorage.getItem(`ir.${token}.session`);
  const ownerKey = localStorage.getItem(`ir.owner.${token}`) || undefined;
  root.replaceChildren(h('div', { class: 'center-card' }, 'Opening the incident…'));
  let meta;
  try {
    const r = await fetch(`/api/incidents/join/${encodeURIComponent(token)}`);
    if (r.status === 404) return root.replaceChildren(h('div', { class: 'center-card', testid: 'join-invalid' }, h('h2', {}, 'This link is not valid'), h('p', { class: 'muted' }, 'Check the link with the person who sent it.')));
    meta = await r.json();
  } catch {
    return root.replaceChildren(h('div', { class: 'center-card' }, h('h2', {}, 'Cannot reach the server'), h('p', { class: 'muted' }, 'Check your connection and reload.')));
  }
  if (meta.status !== 'active') {
    return root.replaceChildren(h('div', { class: 'center-card', testid: 'join-ended' }, h('h2', {}, 'This incident has ended'), h('p', { class: 'muted' }, 'Live access has been removed.')));
  }
  if (stored) {
    const session = JSON.parse(stored);
    if (session.name) return mountRoom(root, { token, session, ownerKey });
  }
  const name = h('input', { testid: 'join-name', placeholder: 'Your name', required: true, maxlength: 40, autocomplete: 'name', 'aria-label': 'Your name' });
  const role = h('select', { testid: 'join-role', 'aria-label': 'Your role' }, ...Object.entries(ROLES).map(([k, v]) => h('option', { value: k }, v)));
  role.value = ownerKey ? 'drone_operator' : 'other';
  const btn = h('button', { class: 'primary big', type: 'submit', testid: 'join-button' }, 'Join incident');
  const form = h(
    'form',
    { class: 'card', testid: 'join-form', onsubmit: async (e) => {
      e.preventDefault();
      if (!name.value.trim()) return;
      if (!bugsActive.has('double-join')) btn.disabled = true;
      btn.textContent = 'Joining…';
      // check the incident is still open right before entering
      await fetch(`/api/incidents/join/${encodeURIComponent(token)}`).catch(() => undefined);
      mountRoom(root, { token, session: { name: name.value.trim(), role: role.value }, ownerKey });
    } },
    h('h1', { testid: 'join-title' }, meta.name),
    h('p', { class: 'muted' }, 'You are joining a live incident. You will see only this incident, only while it lasts.'),
    h('label', {}, 'Your name', name),
    h('label', {}, 'Who are you with?', role),
    btn,
  );
  root.replaceChildren(h('main', { class: 'landing' }, form));
  name.focus();
}

// ------------------------------------------------------------------ review
function reviewPage(id) {
  const key = new URLSearchParams(location.hash.slice(1)).get('key') || '';
  return mountReview(root, { id, key });
}

window.addEventListener('popstate', route);
await loadBugs();
route();
