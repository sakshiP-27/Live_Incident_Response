import { Router } from 'express';
import { BUG_CATALOG, bugs } from './bugs.js';
import type { IncidentService } from './service.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export function incidentRouter(svc: IncidentService): Router {
  const r = Router();

  // Start an incident. Anyone can start one in this demo (no organisation accounts: see the design doc).
  r.post('/incidents', (req, res) => {
    const inc = svc.create(req.body ?? {});
    const origin = `${req.protocol}://${req.get('host')}`;
    res.status(201).json({
      id: inc.id,
      joinToken: inc.joinToken,
      ownerKey: inc.ownerKey,
      joinUrl: `${origin}/app/i/${inc.joinToken}`,
      reviewUrl: `${origin}/app/review/${inc.id}`,
    });
  });

  // What a person sees before they join: the name and whether it is still open. Nothing else.
  r.get('/incidents/join/:token', (req, res) => {
    const inc = svc.byJoinToken(req.params.token);
    if (!inc) return res.status(404).json({ error: 'not_found' });
    res.json({ name: inc.state.incident.name, status: inc.state.incident.status });
  });

  // The record. Only the owner key opens it, and it stays read-only.
  r.get('/incidents/:id/record', (req, res) => {
    const inc = svc.incidents.get(req.params.id);
    const key = String(req.query.key ?? '');
    if (!inc || key !== inc.ownerKey) return res.status(404).json({ error: 'not_found' });
    res.json({
      id: inc.id,
      status: inc.state.incident.status,
      verified: svc.verify(inc),
      finalHash: inc.lastHash,
      events: inc.events,
      serverNow: Date.now(),
    });
  });

  r.get('/incidents/:id/media/:mid', (req, res) => {
    const inc = svc.incidents.get(req.params.id);
    const t = String(req.query.t ?? '');
    if (!inc || (t !== inc.ownerKey && !(t === inc.joinToken && svc.isActive(inc)))) return res.status(404).end();
    const m = svc.media(inc, req.params.mid);
    if (!m) return res.status(404).end();
    res.setHeader('content-type', m.mime);
    res.setHeader('cache-control', 'private, max-age=3600');
    res.send(m.buf);
  });

  // Bug switches (demo only). The web app reads the list on load.
  r.get('/bugs', (_req, res) => res.json({ active: bugs.list() }));
  r.post('/bugs', (req, res) => {
    const names = Array.isArray(req.body?.active) ? (req.body.active as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    res.json({ active: bugs.set(names) });
  });
  r.get('/bugs/catalog', (_req, res) => res.json(BUG_CATALOG));

  return r;
}
