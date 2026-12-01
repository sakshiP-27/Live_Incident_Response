import { io } from 'socket.io-client';
import type { Page } from '@playwright/test';
import type { Scenario, Actor } from '../lib/harness.js';
import { BASE, sim, until, sleep, haversine } from '../lib/api.js';

async function frameSignature(a: Actor): Promise<number[] | null> {
  return a.page.evaluate(() => {
    const v = document.querySelector('[data-testid=video-player]') as HTMLVideoElement | null;
    if (!v || !v.videoWidth) return null;
    const c = document.createElement('canvas');
    c.width = 16;
    c.height = 9;
    const g = c.getContext('2d')!;
    g.drawImage(v, 0, 0, 16, 9);
    const d = g.getImageData(0, 0, 16, 9).data;
    const out: number[] = [];
    for (let i = 0; i < d.length; i += 4) out.push((d[i] + d[i + 1] + d[i + 2]) / 3);
    return out;
  });
}

const meanDiff = (a: number[], b: number[]) => a.reduce((s, x, i) => s + Math.abs(x - b[i]), 0) / a.length;

async function framesDecoded(a: Actor): Promise<number> {
  return a.page.evaluate(() => (document.querySelector('[data-testid=video-player]') as HTMLVideoElement | null)?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0);
}

/** Level 2: does what is shown match the live data behind it. */
export const level2: Scenario[] = [
  {
    id: 'L2-drone-position-truth',
    title: 'Every drone appears where the simulator says it is',
    level: 2,
    category: 'Map and geospatial',
    reqs: ['FR-2.3', 'FR-3.2'],
    async run(s) {
      await sim.command('drone-2', 'takeoff');
      await sim.command('drone-3', 'takeoff');
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'Positions');
      await sleep(6000);
      const truth = await sim.state();
      for (const id of Object.keys(truth.drones)) {
        const t = { lat: truth.drones[id].latitude, lng: truth.drones[id].longitude };
        const ui = await until(() => owner.dronePos(id), 5000);
        if (!ui) {
          s.check('FR-2.3', `${id} is on the map`, false, 'no marker');
          continue;
        }
        const d = haversine(t, { lat: ui.lat, lng: ui.lng });
        s.check('FR-2.3', `${id} marker is within 40 m of the true position`, d < 40, `${d.toFixed(0)} m off (flying drones move 10 m/s, so tolerance covers about 2 s of travel)`);
        // the DOM attribute could be right while the pixel is wrong: check where it is really drawn
        const px = await owner.page.evaluate((droneId) => {
          const el = document.querySelector(`[data-testid=drone-marker-${droneId}]`) as HTMLElement;
          const mapEl = document.getElementById('map') as any;
          const map = mapEl.__map;
          const p = map.latLngToContainerPoint([Number(el.getAttribute('data-lat')), Number(el.getAttribute('data-lng'))]);
          const r = el.getBoundingClientRect();
          const m = mapEl.getBoundingClientRect();
          return { dx: r.left + r.width / 2 - m.left - p.x, dy: r.top + r.height / 2 - m.top - p.y };
        }, id);
        s.check('FR-2.3', `${id} is drawn at the pixel its coordinates map to`, Math.hypot(px.dx, px.dy) < 30, `${px.dx.toFixed(0)},${px.dy.toFixed(0)} px`);
      }
      await owner.tab('drone');
      await owner.tid('drone-chip-drone-3').click();
      const panel = await owner.tid('drone-position').getAttribute('data-lat');
      const t3x = (await sim.state()).drones['drone-3'];
      const t3 = { lat: t3x.latitude, lng: t3x.longitude };
      s.check('FR-3.2', 'drone panel shows drone-3\u2019s own position, not another drone\u2019s', !!panel && haversine(t3, { lat: Number(panel), lng: Number(await owner.tid('drone-position').getAttribute('data-lng')) }) < 40, `panel lat ${panel}`);
      await owner.shot('positions');
      await sim.reset();
    },
  },
  {
    id: 'L2-video-switch',
    title: 'Switching drone switches the video, not only the label',
    level: 2,
    category: 'Video and media',
    reqs: ['FR-2.3', 'FR-3.2'],
    async run(s) {
      // The clips are moving pictures, so two moments of the same clip also differ. To judge by content, the
      // test plays each drone's stream itself (straight from the video server, outside the product) as a
      // reference, and the product must end up showing the stream of the drone that was selected.
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'Video switch');
      const urls: Record<string, string> = {};
      const probe = io(BASE, { auth: { 'org-id': 'flytbase' }, transports: ['websocket'] });
      for (const d of ['drone-1', 'drone-3']) {
        const topic = `flytbase/${d}/telemetry/video`;
        await new Promise<void>((res) => {
          probe.on(topic, (p: any) => {
            if (p?.url) {
              urls[d] = p.url;
              res();
            }
          });
          probe.emit('Subscribe', { topic });
        });
      }
      probe.close();
      s.step(`reference streams: ${JSON.stringify(urls)}`);
      const refs: Record<string, Page> = {};
      for (const d of ['drone-1', 'drone-3']) {
        const page = await owner.ctx.newPage();
        await page.goto(`${BASE}/app/vendor/leaflet.css`);
        await page.evaluate(async (url) => {
          const v = document.createElement('video');
          v.id = 'ref';
          v.muted = true;
          v.autoplay = true;
          v.playsInline = true;
          document.body.append(v);
          const pc = new RTCPeerConnection({ iceServers: [] });
          pc.addTransceiver('video', { direction: 'recvonly' });
          pc.ontrack = (e) => {
            v.srcObject = e.streams[0] || new MediaStream([e.track]);
            v.play().catch(() => undefined);
          };
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await new Promise((r) => setTimeout(r, 1200));
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: pc.localDescription!.sdp });
          await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
        }, urls[d]);
        refs[d] = page;
      }
      const sig = (page: Page, sel: string) =>
        page.evaluate((q) => {
          const v = document.querySelector(q) as HTMLVideoElement | null;
          if (!v || !v.videoWidth) return null;
          const c = document.createElement('canvas');
          c.width = 16;
          c.height = 9;
          const g = c.getContext('2d')!;
          g.drawImage(v, 0, 0, 16, 9);
          const d = g.getImageData(0, 0, 16, 9).data;
          const out: number[] = [];
          for (let i = 0; i < d.length; i += 4) out.push((d[i] + d[i + 1] + d[i + 2]) / 3);
          return out;
        }, sel);
      await owner.tab('drone');
      await owner.tid('drone-chip-drone-1').click();
      for (const [page, sel] of [[owner.page, '[data-testid=video-player]'], [refs['drone-1'], '#ref'], [refs['drone-3'], '#ref']] as const) {
        await until(async () => (await sig(page, sel)) !== null, 15000);
      }
      const refDiff = meanDiff((await sig(refs['drone-1'], '#ref'))!, (await sig(refs['drone-3'], '#ref'))!);
      s.check('FR-3.2', 'the two reference streams really look different (test sanity)', refDiff > 6, `difference ${refDiff.toFixed(1)}`);
      const classify = async () => {
        const votes = { d1: 0, d3: 0 };
        for (let i = 0; i < 5; i++) {
          const [x, r1, r3] = [await sig(owner.page, '[data-testid=video-player]'), await sig(refs['drone-1'], '#ref'), await sig(refs['drone-3'], '#ref')];
          if (x && r1 && r3) meanDiff(x, r1) < meanDiff(x, r3) ? votes.d1++ : votes.d3++;
          await sleep(400);
        }
        return votes;
      };
      await sleep(1500);
      const before = await classify();
      s.check('FR-3.2', 'with Drone 1 selected the picture is Drone 1\u2019s stream', before.d1 >= 4, JSON.stringify(before));
      await owner.tid('drone-chip-drone-3').click();
      const label = (await owner.tid('video-label').textContent()) ?? '';
      s.check('FR-3.2', 'video label names the selected drone', /Drone 3/.test(label), label);
      await sleep(5000);
      const after = await classify();
      s.check('FR-3.2', 'after switching to Drone 3 the picture is Drone 3\u2019s stream, not the previous one', after.d3 >= 4, JSON.stringify(after));
      await owner.shot('after-switch');
    },
  },
  {
    id: 'L2-video-freeze-honest',
    title: 'A frozen video is never labelled live, and recovers',
    level: 2,
    category: 'Video and media',
    reqs: ['§8.1', 'G4'],
    exclusive: true,
    async run(s) {
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'Video freeze');
      await owner.tab('drone');
      await owner.tid('drone-chip-drone-1').click();
      await until(async () => (await owner.state('video-state')) === 'live', 15000);
      s.check('§8.1', 'video starts as live', (await owner.state('video-state')) === 'live', String(await owner.state('video-state')));
      s.step('inject fault: video-freeze on drone-1 for 10 s');
      await sim.fault('video-freeze', { deviceId: 'drone-1', seconds: 10 });
      let last = await framesDecoded(owner);
      let lastChange = Date.now();
      let liveWhileFrozen = 0;
      let sawStale = false;
      const trace: string[] = [];
      const end = Date.now() + 22000;
      while (Date.now() < end) {
        await sleep(500);
        const n = await framesDecoded(owner);
        if (n !== last) {
          last = n;
          lastChange = Date.now();
        }
        const st = await owner.state('video-state');
        const frozenFor = Date.now() - lastChange;
        trace.push(`${(frozenFor / 1000).toFixed(1)}s:${st}`);
        if (frozenFor > 3500 && st === 'live') liveWhileFrozen++;
        if (st === 'stale' || st === 'disconnected') sawStale = true;
      }
      s.check('§8.1', 'while no new frames arrive for more than 3.5 s the video never says "live"', liveWhileFrozen === 0, `${liveWhileFrozen} samples said live while frozen; trace tail ${trace.slice(-8).join(' ')}`);
      s.check('§8.1', 'the frozen video was shown as stale or disconnected at some point', sawStale);
      const back = await until(async () => (await owner.state('video-state')) === 'live', 15000);
      s.check('§8.1', 'after the fault ends the video returns to live on its own', !!back);
      await owner.shot('after-freeze');
    },
  },
  {
    id: 'L2-telemetry-stale-honest',
    title: 'When telemetry stops, positions turn delayed then stale, never stay live',
    level: 2,
    category: 'Telemetry',
    reqs: ['§8.1', 'G4', 'FR-3.2'],
    exclusive: true,
    async run(s) {
      await sim.clearFaults();
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'Stale telemetry');
      await owner.tab('drone');
      await owner.tid('drone-chip-drone-1').click();
      await until(async () => (await owner.state('drone-overall')) === 'live', 8000);
      s.check('§8.1', 'drone starts as live', (await owner.state('drone-overall')) === 'live');
      s.step('inject fault: socket-drop 100% (no telemetry reaches the browsers)');
      await sim.fault('socket-drop', { value: 100 });
      const t0 = Date.now();
      const seen: Record<string, string> = {};
      let liveLate = 0;
      while (Date.now() - t0 < 13000) {
        await sleep(500);
        const age = (Date.now() - t0) / 1000;
        const st = (await owner.state('drone-overall')) ?? 'none';
        const marker = (await owner.dronePos('drone-1'))?.fresh ?? 'none';
        seen[`${Math.floor(age)}s`] = `${st}/${marker}`;
        if (age > 10 && (st === 'live' || marker === 'live')) liveLate++;
      }
      s.check('§8.1', 'after 10 s without telemetry neither the panel nor the map marker says "live"', liveLate === 0, JSON.stringify(seen));
      const final = await owner.state('drone-overall');
      s.check('§8.1', 'after 13 s the drone is shown as stale', final === 'stale' || final === 'disconnected', String(final));
      const row = await owner.tid('telemetry-state-global_position').getAttribute('data-state');
      s.check('FR-3.2', 'each telemetry group carries its own freshness state', row === 'stale', String(row));
      await owner.shot('stale');
      await sim.clearFaults();
      const back = await until(async () => (await owner.state('drone-overall')) === 'live', 10000);
      s.check('§8.1', 'telemetry returns to live after the fault is cleared', !!back);
    },
  },
  {
    id: 'L2-unknown-telemetry-field',
    title: 'A telemetry field the product has never seen still shows up',
    level: 2,
    category: 'Telemetry',
    reqs: ['FR-3.3'],
    async run(s) {
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'Unknown field');
      await owner.tab('drone');
      await owner.tid('drone-chip-drone-1').click();
      const simSock = io(`${BASE}/sim`, { auth: { secret: 'sim-secret' }, transports: ['websocket'] });
      await new Promise<void>((r) => simSock.on('connect', () => r()));
      s.step('a second simulator publishes drone-1 attribute "radiation" with fields never defined by the product');
      const pub = setInterval(() => simSock.emit('publish', { topic: 'flytbase/drone-1/telemetry/radiation', payload: { level: 3.25, unit: 'uSv/h', probe: { depth: 7 } } }), 500);
      const ok = await until(async () => (await owner.tid('telemetry-radiation-level').textContent())?.includes('3.25'), 8000);
      clearInterval(pub);
      simSock.close();
      s.check('FR-3.3', 'new attribute and field "radiation.level" are displayed with their value', !!ok);
      const nested = await owner.tid('telemetry-radiation-probe.depth').count();
      s.check('FR-3.3', 'nested fields are displayed too', nested === 1);
      const chip = await owner.tid('telemetry-state-radiation').getAttribute('data-state').catch(() => null);
      s.check('§8.1', 'the new attribute carries a freshness state', !!chip, String(chip));
    },
  },
];
