import type { Scenario } from '../lib/harness.js';
import { BASE, createIncident, rawClient, record, until, sleep, verifyChain, haversine } from '../lib/api.js';

/** Level 3: behaviour across users, time and failures. */
export const level3: Scenario[] = [
  {
    id: 'L3-marker-sync',
    title: 'What one person draws reaches everyone, once, in the same place',
    level: 3,
    category: 'Real-time and multi-user',
    reqs: ['FR-4.3', 'FR-4.4', 'G2'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Marker sync');
      const g1 = await s.actor('Gabe');
      const g2 = await s.actor('Hana');
      for (const g of [g1, g2]) {
        await g.openJoin(url);
        await g.join('fire');
      }
      await owner.drawArea('No-go north', 'nogo');
      const mine = await until(async () => ((await owner.markers()).length === 1 ? (await owner.markers())[0] : false), 5000);
      const t0 = Date.now();
      for (const g of [g1, g2]) {
        const got = await until(async () => ((await g.markers()).length >= 1 ? await g.markers() : false), 5000);
        s.check('G2', `${g.name} receives the area within 5 s`, !!got, `${Date.now() - t0} ms`);
        await sleep(1200);
        const list = await g.markers();
        s.check('G2', `${g.name} sees the area exactly once`, list.length === 1, `${list.length} markers`);
        s.check('FR-4.3', `${g.name} sees the area at exactly the coordinates the owner drew`, !!mine && list.length > 0 && list[0].coords === mine.coords, `owner ${mine?.coords?.slice(0, 60)} vs ${g.name} ${list[0]?.coords?.slice(0, 60)}`);
      }
      // the boundary changes: old one must stop applying everywhere
      await owner.drawArea('No-go north (bigger)', 'nogo', true);
      await sleep(1500);
      for (const a of [owner, g1, g2]) {
        const n = (await a.markers()).length;
        s.check('§6.2', `${a.name} sees only the new boundary after it was replaced`, n === 1, `${n} markers`);
      }
    },
  },
  {
    id: 'L3-network-recovery',
    title: 'A dead spot loses nothing and duplicates nothing',
    level: 3,
    category: 'Network and recovery',
    reqs: ['§8.3', 'G5', 'FR-1.4', '§6.4', '§6.6'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Dead spot');
      const crew = await s.actor('Casey');
      await crew.openJoin(url);
      await crew.join('fire');
      await owner.send('Message one');
      await until(async () => (await crew.tab('chat'), (await crew.messages()).length === 1), 5000);
      s.step('Casey loses network (offline) for about 12 s');
      await crew.ctx.setOffline(true);
      const badge = await until(async () => !/^connected$/.test((await crew.tid('conn-badge').textContent()) ?? ''), 10000);
      s.check('§6.6', 'Casey\u2019s screen says the connection is lost', !!badge, (await crew.tid('conn-badge').textContent()) ?? '');
      const droneState = await crew.page.evaluate(() => document.querySelector('[data-testid=drone-marker-drone-1]')?.getAttribute('data-fresh'));
      s.check('§8.1', 'while offline Casey\u2019s drone marker is not shown as live', droneState !== 'live', String(droneState));
      await owner.send('Message two while you were away');
      await owner.send('Message three');
      await owner.drawArea('Staging', 'staging');
      const offlineSeen = await until(async () => (await owner.roster()).find((p) => p.name === 'Casey')?.status === 'offline', 16000);
      s.check('FR-1.4', 'the owner is told that Casey is disconnected', !!offlineSeen, JSON.stringify(await owner.roster()));
      await owner.shot('owner-sees-offline');
      await crew.ctx.setOffline(false);
      const online = await until(async () => /^connected/.test((await crew.tid('conn-badge').textContent()) ?? ''), 15000);
      s.check('§8.3', 'Casey reconnects automatically', !!online);
      await crew.tab('chat');
      // second kind of interruption: the connection itself breaks (not just a stall) while messages keep coming
      await owner.send('Message four');
      s.step('Casey\u2019s socket connection is cut once (transport drop) and has to reconnect');
      await crew.page.evaluate(() => (window as any).__incidentSocket.io.engine.close());
      await owner.send('Message five');
      await sleep(5000);
      const msgs = await crew.messages();
      const texts = msgs.map((m) => m.text);
      s.check('§8.3', 'Casey got every message sent while away', ['Message one', 'Message two while you were away', 'Message three', 'Message four', 'Message five'].every((t) => texts.includes(t)), JSON.stringify(texts));
      s.check('§8.3', 'no message is shown twice after recovery', new Set(msgs.map((m) => m.id)).size === msgs.length && texts.length === 5, `${msgs.length} bubbles, ${new Set(msgs.map((m) => m.id)).size} distinct`);
      await crew.tab('log');
      const seqs = await crew.page.$$eval('[data-testid=activity-row]', (r) => r.map((x) => (x as HTMLElement).dataset.seq));
      s.check('§8.3', 'the activity log has no duplicate entries after recovery', new Set(seqs).size === seqs.length, `${seqs.length} rows, ${new Set(seqs).size} distinct`);
      s.check('§8.3', 'the map has the one staging marker, not copies', (await crew.markers()).length === 1, `${(await crew.markers()).length}`);
      const back = await until(async () => (await owner.roster()).find((p) => p.name === 'Casey')?.status === 'online', 8000);
      const caseys = (await owner.roster()).filter((p) => p.name === 'Casey').length;
      s.check('FR-1.4', 'the owner sees Casey come back as the same person, once', !!back && caseys === 1, `${caseys} entries`);
      await crew.shot('after');
    },
  },
  {
    id: 'L3-incident-end-closes-access',
    title: 'Ending the incident cuts off live access and keeps the record read-only',
    level: 3,
    category: 'Security and permissions',
    reqs: ['FR-1.5', 'FR-1.6', '§8.4', 'FR-5.3', '§8.5'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'End access');
      const token = decodeURIComponent(url.split('/app/i/')[1]);
      const guest = await s.actor('Gabe');
      await guest.openJoin(url);
      await guest.join('police');
      const inspector = rawClient(token, 'Probe');
      const joined = await inspector.join();
      s.check('FR-1.3', 'a raw client with only the link can join (no account)', joined.ok === true);
      const pre = await inspector.call('message:send', { text: 'before end', to: { type: 'all' } });
      s.check('FR-4.2', 'a joined participant can send before the end', pre.ok === true);
      const key = (await owner.page.evaluate((t) => localStorage.getItem(`ir.owner.${t}`), token)) as string;
      await owner.tid('btn-end').click();
      await owner.tid('end-confirm-yes').click();
      const guestGone = await until(async () => await guest.page.getByTestId('ended-screen').isVisible(), 6000);
      s.check('FR-1.5', 'the guest\u2019s screen switches to "ended" within 6 s', !!guestGone);
      await sleep(1500);
      s.check('FR-1.5', 'the guest no longer shows any incident data after the end', (await guest.page.getByTestId('chat-list').count()) === 0 && (await guest.page.locator('[data-testid^=marker-]').count()) === 0);
      const post1 = await inspector.call('message:send', { text: 'after end', to: { type: 'all' } });
      const post2 = await inspector.call('marker:add', { kind: 'hazard', shape: 'point', coords: [[18.56, 73.69]], label: 'late' });
      s.check('FR-1.5', 'writes from a connected client are rejected after the end', post1.ok !== true && post2.ok !== true, JSON.stringify([post1, post2]));
      const again = rawClient(token, 'Latecomer');
      const rejoin = await again.join();
      s.check('FR-1.5', 'the link can no longer be used to join', rejoin.ok !== true, JSON.stringify(rejoin).slice(0, 120));
      const late = await s.actor('Late');
      await late.openJoin(url);
      s.check('FR-1.5', 'opening the link in a browser shows that the incident has ended', !!(await until(async () => await late.page.getByTestId('join-ended').isVisible(), 6000)));
      const id = (await owner.page.evaluate(() => (window as any).__room?.S?.state?.incident?.id)) as string | undefined;
      if (id) {
        const rec = await record(id, key);
        const endIdx = rec.events.findIndex((e: any) => e.type === 'incident.ended');
        s.check('§8.5', 'nothing is recorded after the incident-ended event', endIdx === rec.events.length - 1, `ended at ${endIdx + 1} of ${rec.events.length}`);
        const noKey = await fetch(`${BASE}/api/incidents/${id}/record`);
        const wrongKey = await fetch(`${BASE}/api/incidents/${id}/record?key=${token}`);
        s.check('§8.4', 'the record cannot be opened with no key or with the join link token', noKey.status === 404 && wrongKey.status === 404, `${noKey.status}/${wrongKey.status}`);
        const put = await fetch(`${BASE}/api/incidents/${id}/record?key=${key}`, { method: 'PUT', body: '{}', headers: { 'content-type': 'application/json' } });
        s.check('FR-5.3', 'the closed record has no way to be edited over HTTP', put.status >= 400, `PUT -> ${put.status}`);
      }
      inspector.close();
      again.close();
    },
  },
  {
    id: 'L3-audit-record',
    title: 'The record is ordered, attributed correctly, and tamper-evident',
    level: 3,
    category: 'Audit and history',
    reqs: ['FR-5.2', '§8.5', '§6.8'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Audit');
      const token = decodeURIComponent(url.split('/app/i/')[1]);
      const a = rawClient(token, 'Alice', { role: 'fire' });
      const b = rawClient(token, 'Bob', { role: 'police' });
      const ja = await a.join();
      const jb = await b.join();
      const idOf = (j: any) => j.participantId as string;
      await a.call('message:send', { text: 'Alice says pull back', to: { type: 'all' }, urgent: true });
      await sleep(300);
      await b.call('message:send', { text: 'Bob says copy', to: { type: 'all' } });
      await sleep(300);
      await a.call('marker:add', { kind: 'hazard', shape: 'point', coords: [[18.5614, 73.6945]], label: 'Cylinder' });
      await sleep(300);
      await owner.tid('urgent-ack').click(); // Alice's urgent message needs a tap to confirm
      await owner.send('Owner confirms');
      await sleep(500);
      const key = (await owner.page.evaluate((t) => localStorage.getItem(`ir.owner.${t}`), token)) as string;
      const id = (await owner.page.evaluate(() => (window as any).__room.S.state.incident.id)) as string;
      await owner.tid('btn-end').click();
      await owner.tid('end-confirm-yes').click();
      await sleep(1000);
      const rec = await record(id, key);
      const ev = rec.events as any[];
      s.check('§8.5', 'events are numbered 1..n without gaps', ev.every((e, i) => e.seq === i + 1), `${ev.length} events`);
      s.check('§8.5', 'timestamps never go backwards', ev.every((e, i) => i === 0 || e.ts >= ev[i - 1].ts));
      s.check('§8.5', 'the hash chain verifies (nothing was edited or removed)', verifyChain(ev).ok && rec.verified === true);
      const sent = ev.filter((e) => e.type === 'message.sent');
      const byText = (t: string) => sent.find((e) => e.data.message.text === t);
      const wrong: string[] = [];
      for (const [text, who] of [['Alice says pull back', idOf(ja)], ['Bob says copy', idOf(jb)]] as const) {
        const e = byText(text);
        if (!e || e.actor !== who || e.data.message.from !== who) wrong.push(`${text}: recorded actor ${e?.actor}, sender ${who}`);
      }
      s.check('§6.8', 'every message is attributed to the person who sent it', wrong.length === 0, wrong.join('; '));
      s.check('FR-5.2', 'start, joins, markers, messages and end are all in the record', ['incident.started', 'participant.joined', 'marker.added', 'message.sent', 'incident.ended'].every((t) => ev.some((e) => e.type === t)));
      const markerEv = ev.find((e) => e.type === 'marker.added');
      s.check('§6.8', 'a marker is attributed to its author', markerEv?.actor === idOf(ja), `actor ${markerEv?.actor} vs ${idOf(ja)}`);
      s.check('FR-5.2', 'drone activity is part of the record', ev.some((e) => e.type === 'drone.sample' || e.type === 'drone.freshness'));
      a.close();
      b.close();
    },
  },
  {
    id: 'L3-late-joiner-catch-up',
    title: 'Someone who arrives late can understand what happened without a briefing',
    level: 3,
    category: 'State and persistence',
    reqs: ['FR-5.1', 'G6', '§6.7'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Late joiner');
      await owner.drawArea('No-go east', 'nogo');
      await owner.send('Evacuate warehouse 4', { urgent: true });
      await owner.send('Gas supply being isolated');
      await sleep(31000); // the briefing opens automatically after 30 s of incident age
      const late = await s.actor('Hazmat Lead');
      await late.openJoin(url);
      await late.tid('join-name').fill('Hazmat Lead');
      await late.tid('join-role').selectOption('utility');
      await late.tid('join-button').click();
      await late.page.waitForSelector('[data-testid=room]');
      const brief = await until(async () => (await late.page.getByTestId('briefing').isVisible()) && ((await late.tid('briefing').textContent()) ?? ''), 8000);
      s.check('FR-5.1', 'a late joiner is shown a catch-up summary on arrival', !!brief);
      s.check('FR-5.1', 'the summary mentions the no-go area and the urgent message', !!brief && /No-go east/.test(brief) && /Evacuate warehouse 4/.test(brief), String(brief).slice(0, 200));
      await late.shot('briefing');
      await late.tid('briefing-close').click();
      await late.tab('chat');
      const texts = (await late.messages()).map((m) => m.text);
      s.check('FR-5.1', 'earlier messages are in the late joiner\u2019s chat', texts.includes('Evacuate warehouse 4') && texts.includes('Gas supply being isolated'), JSON.stringify(texts));
      s.check('FR-5.1', 'the earlier no-go area is on the late joiner\u2019s map', (await late.markers()).length === 1);
      await late.tab('log');
      const rows = await late.page.$$eval('[data-testid=activity-row]', (r) => r.map((x) => x.textContent ?? ''));
      s.check('FR-5.1', 'the activity log shows what happened before they arrived', rows.some((r) => /started/.test(r)) && rows.some((r) => /Olivia/.test(r)), `${rows.length} rows`);
    },
  },
  {
    id: 'L3-urgent-receipts',
    title: 'An urgent order shows who received and who confirmed it',
    level: 3,
    category: 'Real-time and multi-user',
    reqs: ['§6.4', 'FR-4.2'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Receipts');
      const g1 = await s.actor('Gabe');
      const g2 = await s.actor('Hana');
      for (const g of [g1, g2]) {
        await g.openJoin(url);
        await g.join('fire');
      }
      await owner.send('PULL BACK NOW', { urgent: true });
      for (const g of [g1, g2]) {
        const modal = await until(async () => await g.page.getByTestId('urgent-modal').isVisible(), 5000);
        s.check('§6.4', `${g.name} gets a full-screen urgent alert`, !!modal);
      }
      await g1.tid('urgent-ack').click();
      await owner.tab('chat');
      const rec = await until(async () => {
        const m = (await owner.messages()).find((x) => x.text === 'PULL BACK NOW');
        return m && /Delivered 2\/2/.test(m.receipts) && /Confirmed 1\/2/.test(m.receipts) ? m.receipts : false;
      }, 6000);
      const now = (await owner.messages()).find((x) => x.text === 'PULL BACK NOW')?.receipts;
      s.check('§6.4', 'the owner sees "Delivered 2/2" and "Confirmed 1/2"', !!rec, `receipts text: ${now}`);
      await owner.shot('receipts');
    },
  },
  {
    id: 'L3-people-locations',
    title: 'People appear where they are, move when they move, and silence is visible',
    level: 3,
    category: 'Map and geospatial',
    reqs: ['FR-2.2', '§6.1', '§6.6'],
    async run(s) {
      const A = { lat: 18.5619, lng: 73.6949 };
      const B = { lat: 18.5607, lng: 73.6958 };
      const owner = await s.actor('Olivia', { geo: null });
      const url = await s.startIncident(owner, 'Locations');
      const g1 = await s.actor('Gabe', { geo: A });
      const g2 = await s.actor('Hana', { geo: B });
      for (const g of [g1, g2]) {
        await g.openJoin(url);
        await g.join('fire');
      }
      const find = async (viewer: typeof owner, name: string) =>
        viewer.page.evaluate((n) => {
          const el = document.querySelector(`[data-testid^=person-marker-][data-name="${n}"]`);
          return el ? { lat: Number(el.getAttribute('data-lat')), lng: Number(el.getAttribute('data-lng')), fresh: el.getAttribute('data-fresh') } : null;
        }, name);
      for (const viewer of [owner, g2]) {
        const seen = await until(() => find(viewer, 'Gabe'), 8000);
        const d = seen ? haversine(seen, A) : Infinity;
        s.check('FR-2.2', `${viewer.name} sees Gabe within 5 m of his real position`, d < 5, `${d.toFixed(1)} m`);
      }
      const A2 = { lat: 18.5625, lng: 73.6952 };
      await g1.ctx.setGeolocation({ latitude: A2.lat, longitude: A2.lng });
      const moved = await until(async () => {
        const p = await find(owner, 'Gabe');
        return p && haversine(p, A2) < 5 ? p : false;
      }, 8000);
      s.check('FR-2.2', 'when Gabe moves, the owner\u2019s map follows within 8 s', !!moved);
      const chip = await owner.tid('tab-people').click().then(async () => owner.page.locator('[data-testid^=person-loc-]').first().getAttribute('data-state'));
      s.check('§8.1', 'location freshness is shown on the people list', ['live', 'delayed', 'stale', 'disconnected', 'unavailable'].includes(String(chip)), String(chip));
      // Hana loses her connection: Gabe must not keep seeing her as live
      await g2.ctx.setOffline(true);
      await sleep(11000);
      const hanaOnGabe = await g1.page.evaluate(() => {
        const row = [...document.querySelectorAll('[data-testid=people-list] .person')].find((r) => (r as HTMLElement).dataset.name === 'Hana') as HTMLElement | undefined;
        return row?.dataset.status ?? null;
      });
      s.check('§6.6', 'when Hana drops off, Gabe is told she is disconnected, not online', hanaOnGabe === 'offline', String(hanaOnGabe));
      const marker = await find(g1, 'Hana');
      s.check('§6.6', 'Hana\u2019s last position stays on the map but is not marked live', !marker || marker.fresh !== 'live', JSON.stringify(marker));
      await g2.ctx.setOffline(false);
    },
  },
  {
    id: 'L3-drone-requests',
    title: 'A field request reaches the drone team and its status comes back',
    level: 3,
    category: 'End-to-end workflow',
    reqs: ['§6.5', 'FR-4.3', 'FR-4.4'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Requests');
      const crew = await s.actor('Casey');
      await crew.openJoin(url);
      await crew.join('fire');
      await crew.tab('drone');
      await crew.tid('ask-text').fill('Can you look behind building C?');
      await crew.tid('ask-target').selectOption('center');
      await crew.tid('ask-send').click();
      await owner.tab('drone');
      const seen = await until(async () => (await owner.tid('request-text').first().textContent())?.includes('building C'), 6000);
      s.check('§6.5', 'the drone operator sees the request with its text', !!seen);
      const hasPlace = await owner.page.locator('[data-testid=requests] .link').count();
      s.check('FR-4.3', 'the request carries the place the crew pointed at', hasPlace >= 1);
      await owner.tid('request-ack').first().click();
      const status = await until(async () => (await crew.page.locator('[data-testid=request]').first().getAttribute('data-status')) === 'ack', 5000);
      s.check('§6.5', 'the crew sees that the drone team is on it', !!status);
      await owner.tid('request-done').first().click();
      const done = await until(async () => (await crew.page.locator('[data-testid=request]').first().getAttribute('data-status')) === 'done', 5000);
      s.check('§6.5', 'and later that it is done', !!done);
      const asOutsider = await crew.page.locator('[data-testid=request-ack]').count();
      s.check('§8.4', 'a non-operator cannot mark requests as handled from their own screen', asOutsider === 0);
    },
  },
  {
    id: 'L3-access-isolation',
    title: 'Links are hard to guess and one incident cannot be seen from another',
    level: 3,
    category: 'Security and permissions',
    reqs: ['FR-1.2', 'FR-1.6', '§8.4'],
    async run(s) {
      const incs = [await createIncident('Sec A'), await createIncident('Sec B'), await createIncident('Sec C')];
      const tokens = incs.map((i) => i.joinToken);
      s.check('FR-1.2', 'join tokens are at least 24 characters', tokens.every((t) => t.length >= 24), tokens.join(' '));
      const pre = tokens[0].slice(0, 4);
      s.check('FR-1.2', 'join tokens do not share a predictable pattern', !tokens.every((t) => t.startsWith(pre)) && !/^\w+-\d+$/.test(tokens[0]), tokens.join(' '));
      const guess = await fetch(`${BASE}/api/incidents/join/inc-1`);
      s.check('FR-1.2', 'a guessed token like "inc-1" does not open an incident', guess.status === 404, String(guess.status));
      const a = rawClient(tokens[0], 'Spy');
      const ja = await a.join();
      const names = JSON.stringify(ja.events ?? []);
      s.check('FR-1.6', 'a participant of A sees nothing from B or C', !names.includes('Sec B') && !names.includes('Sec C') && names.includes('Sec A'));
      const cross = await a.call('marker:add', { kind: 'poi', shape: 'point', coords: [[18.56, 73.69]], label: 'cross' });
      const recB = await record(incs[1].id, incs[1].ownerKey);
      s.check('FR-1.6', 'a participant of A cannot change incident B', !recB.events.some((e: any) => e.type === 'marker.added'), JSON.stringify(cross));
      const asJoin = await fetch(`${BASE}/api/incidents/${incs[0].id}/record?key=${tokens[0]}`);
      const asOther = await fetch(`${BASE}/api/incidents/${incs[0].id}/record?key=${incs[1].ownerKey}`);
      s.check('§8.4', 'neither the join token nor another incident\u2019s owner key opens the record', asJoin.status === 404 && asOther.status === 404, `${asJoin.status}/${asOther.status}`);
      const media = await fetch(`${BASE}/api/incidents/${incs[0].id}/media/sh_1`);
      s.check('§8.4', 'shared media cannot be fetched without the incident token', media.status === 404, String(media.status));
      a.close();
    },
  },
];
