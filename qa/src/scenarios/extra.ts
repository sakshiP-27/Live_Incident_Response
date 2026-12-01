import type { Scenario } from '../lib/harness.js';
import { createIncident, rawClient, sim, until, sleep } from '../lib/api.js';

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

export const extra: Scenario[] = [
  {
    id: 'L3-load-30-participants',
    title: '30 people in one incident all get every message and marker, once, quickly',
    level: 3,
    category: 'Performance',
    reqs: ['G2', 'G3', '§8.3'],
    async run(s) {
      const inc = await createIncident('Load');
      const N = 30;
      const clients = Array.from({ length: N }, (_, i) => rawClient(inc.joinToken, `P${i}`, { role: 'other' }));
      const joined = await Promise.all(clients.map((c) => c.join()));
      s.check('G2', 'all 30 participants join', joined.every((j) => j.ok), `${joined.filter((j) => j.ok).length}/${N}`);
      const droneMsgs = clients.map(() => 0);
      clients.forEach((c, i) => c.socket.on('drones', () => droneMsgs[i]++));
      const sender = clients[0];
      const sent: number[] = [];
      for (let i = 0; i < 20; i++) {
        sent.push(Date.now());
        await sender.call('message:send', { text: `load-${i}`, to: { type: 'all' } });
      }
      await sender.call('marker:add', { kind: 'hazard', shape: 'point', coords: [[18.5614, 73.6945]], label: 'load marker' });
      await sleep(3000);
      const lat: number[] = [];
      let dup = 0;
      let missing = 0;
      for (const c of clients.slice(1)) {
        const msgs = c.events.filter((e) => e.type === 'message.sent');
        const seqs = new Set(c.events.map((e) => e.seq));
        dup += c.events.length - seqs.size;
        missing += 20 - msgs.length;
        if (!c.events.some((e) => e.type === 'marker.added')) missing++;
        for (const m of msgs) lat.push(Date.now() - m.ts < 60000 ? 0 : 0);
      }
      s.check('G3', 'every other participant received all 20 messages and the marker', missing === 0, `${missing} missing`);
      s.check('§8.5', 'nobody received an event twice', dup === 0, `${dup} duplicates`);
      // delivery latency: sender timestamps come from the server clock, so compare arrival against that
      const arrival: number[] = [];
      const probe = rawClient(inc.joinToken, 'Probe');
      await probe.join();
      const t0 = Date.now();
      const stamp = await new Promise<number>((res) => {
        probe.socket.on('event', (e: any) => e.type === 'message.sent' && e.data.message.text === 'latency-probe' && res(Date.now() - e.ts));
        sender.call('message:send', { text: 'latency-probe', to: { type: 'all' } });
      });
      arrival.push(stamp);
      s.check('G3', 'a message reaches another person in under 1.5 s with 30 people connected', stamp < 1500, `${stamp} ms`);
      s.check('G2', 'every client keeps getting the one-per-second drone stream', droneMsgs.every((n) => n >= 2), `min ${Math.min(...droneMsgs)} messages in 3 s`);
      void pct; void lat; void t0;
      probe.close();
      clients.forEach((c) => c.close());
    },
  },
  {
    id: 'L3-delayed-honest',
    title: 'When data arrives late it is shown as delayed, and messages still flow',
    level: 3,
    category: 'Network and recovery',
    reqs: ['§8.1', 'G4', '§8.3'],
    exclusive: true,
    async run(s) {
      await sim.clearFaults();
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Delay');
      const crew = await s.actor('Casey');
      await crew.openJoin(url);
      await crew.join('fire');
      await crew.tab('drone');
      await crew.tid('drone-chip-drone-1').click();
      await until(async () => (await crew.state('drone-overall')) === 'live', 8000);
      s.step('inject fault: socket-delay 3000 ms (every telemetry message arrives about 3-4.5 s late)');
      await sim.fault('socket-delay', { value: 3000 });
      const seen = new Set<string>();
      const end = Date.now() + 14000;
      let live = 0;
      let n = 0;
      while (Date.now() < end) {
        await sleep(500);
        const st = (await crew.state('drone-overall')) ?? 'none';
        seen.add(st);
        if (Date.now() > end - 8000) {
          n++;
          if (st === 'live') live++;
        }
      }
      s.check('§8.1', 'data that arrives 3 s late is never shown as live', live === 0, `${live}/${n} samples said live; states seen: ${[...seen].join(',')}`);
      s.check('§8.1', 'it is shown as delayed or stale instead', seen.has('delayed') || seen.has('stale'), [...seen].join(','));
      await owner.send('Pull back to the road');
      const got = await until(async () => (await crew.tab('chat'), (await crew.messages()).some((m) => m.text === 'Pull back to the road')), 5000);
      s.check('§8.3', 'chat messages are not affected by the telemetry delay', !!got);
      await sim.clearFaults();
      const back = await until(async () => (await crew.tab('drone'), (await crew.state('drone-overall')) === 'live'), 15000);
      s.check('§8.1', 'drone returns to live after the delay is removed', !!back);
      await crew.shot('after');
    },
  },
  {
    id: 'L2-data-saver',
    title: 'Data saver keeps positions and messages, drops video and extras',
    level: 2,
    category: 'Telemetry',
    reqs: ['§8.3', 'G5'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Data saver');
      const crew = await s.actor('Casey', { mobile: true });
      await crew.openJoin(url);
      await crew.join('fire');
      await crew.tab('drone');
      await crew.tid('drone-chip-drone-1').click();
      await until(async () => (await crew.tid('telemetry-group-attitude').count()) > 0, 8000);
      s.check('G5', 'full telemetry is shown before data saver', (await crew.tid('telemetry-group-attitude').count()) > 0);
      await crew.tid('btn-lite').click();
      await sleep(3500);
      s.check('§8.3', 'extra telemetry groups stop being sent in data saver', (await crew.tid('telemetry-group-attitude').count()) === 0);
      const note = (await crew.tid('video-note').textContent()) ?? '';
      s.check('§8.3', 'video is paused and the screen says why', /data saver/i.test(note), note);
      s.check('§8.1', 'the paused video is not labelled live', (await crew.state('video-state')) !== 'live', String(await crew.state('video-state')));
      s.check('§8.3', 'the drone position stays live', (await crew.state('drone-overall')) === 'live', String(await crew.state('drone-overall')));
      const badge = (await crew.tid('conn-badge').textContent()) ?? '';
      s.check('G5', 'the connection badge shows data saver is on', /data saver/i.test(badge), badge);
      await owner.send('Check in');
      await crew.tab('chat');
      s.check('§8.3', 'messages still arrive in data saver', !!(await until(async () => (await crew.messages()).some((m) => m.text === 'Check in'), 5000)));
    },
  },
];

/** Long-running use. Enabled with SOAK_SEC=300 (seconds). */
export const soak: Scenario[] = [
  {
    id: 'L3-soak',
    title: 'After minutes of use nothing leaks, drifts or goes stale',
    level: 3,
    category: 'Long-running use',
    reqs: ['§8.3'],
    async run(s) {
      const secs = Number(process.env.SOAK_SEC ?? 120);
      await sim.command('drone-1', 'takeoff');
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Soak');
      const crew = await s.actor('Casey');
      await crew.openJoin(url);
      await crew.join('fire');
      const probe = async () =>
        crew.page.evaluate(() => ({
          heap: (performance as any).memory?.usedJSHeapSize ?? 0,
          nodes: document.getElementsByTagName('*').length,
          markers: document.querySelectorAll('[data-testid^=drone-marker-]').length,
          fresh: document.querySelector('[data-testid=drone-marker-drone-1]')?.getAttribute('data-fresh'),
        }));
      await sleep(5000);
      const a = await probe();
      const end = Date.now() + secs * 1000;
      let i = 0;
      while (Date.now() < end) {
        await owner.send(`soak ${i++}`);
        await sleep(5000);
      }
      const b = await probe();
      s.check('§8.3', `JS memory grows by less than 40 MB over ${secs} s`, b.heap - a.heap < 40e6, `${((b.heap - a.heap) / 1e6).toFixed(1)} MB`);
      s.check('§8.3', 'page size (DOM nodes) stays bounded', b.nodes < a.nodes * 3 + 500, `${a.nodes} -> ${b.nodes}`);
      s.check('§8.3', 'still exactly one marker per drone', b.markers === a.markers, `${a.markers} -> ${b.markers}`);
      s.check('§8.1', 'drone is still live at the end', b.fresh === 'live', String(b.fresh));
      s.check('§8.3', 'no messages lost', (await crew.messages()).length >= i - 1, `${(await crew.messages()).length} of ${i}`);
      await sim.reset();
    },
  },
];
