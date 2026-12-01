import type { Scenario } from '../lib/harness.js';
import { until, sleep } from '../lib/api.js';

/** Level 1: what one user sees and does. */
export const level1: Scenario[] = [
  {
    id: 'L1-join-once',
    title: 'Joining twice by double click must not add the person twice',
    level: 1,
    category: 'Functional UI',
    reqs: ['FR-1.3', 'FR-1.4'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Join once');
      const guest = await s.actor('Gabe');
      await guest.openJoin(url);
      await guest.join('fire', 2);
      await sleep(1500);
      const rosterGuest = await guest.roster();
      const rosterOwner = await until(async () => ((await owner.roster()).some((p) => p.name.startsWith('Gabe')) ? await owner.roster() : false), 6000);
      const countGabe = (rosterOwner ?? []).filter((p) => p.name.startsWith('Gabe')).length;
      s.check('FR-1.4', 'a person who double-clicks Join appears exactly once in the owner\u2019s participant list', countGabe === 1, `owner sees ${countGabe} entries named Gabe: ${JSON.stringify((rosterOwner ?? []).map((p) => p.name))}`);
      const online = (await owner.tid('people-count').textContent()) ?? '';
      s.check('FR-1.4', 'online count in the header equals the number of distinct people (2)', online.startsWith('2 '), `header says "${online}"`);
      s.check('FR-1.4', 'guest and owner agree on how many people are in the incident', rosterGuest.length === (rosterOwner ?? []).length, `guest sees ${rosterGuest.length}, owner sees ${(rosterOwner ?? []).length}`);
    },
  },
  {
    id: 'L1-phone-usable',
    title: 'On a phone, the core actions are on screen and work',
    level: 1,
    category: 'Responsive UI',
    reqs: ['§8.2', 'FR-4.2'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Phone');
      const phone = await s.actor('Pat', { mobile: true });
      await phone.openJoin(url);
      await phone.join('fire');
      const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      s.check('§8.2', 'the page does not scroll sideways on a 390px phone', overflow <= 1, `overflow ${overflow}px`);
      await phone.tab('chat');
      const send = phone.tid('chat-send');
      const box = await send.boundingBox();
      const vp = phone.page.viewportSize()!;
      const inView = !!box && box.x >= 0 && box.x + box.width <= vp.width && box.y >= 0 && box.y + box.height <= vp.height;
      s.check('§8.2', 'the Send button is visible inside the phone screen', inView, JSON.stringify(box));
      const tabBox = await phone.tid('tab-people').boundingBox();
      s.check('§8.2', 'tap targets are at least 40px tall', !!tabBox && tabBox.height >= 40 && (box?.height ?? 0) >= 36, `tab ${tabBox?.height}px, send ${box?.height}px`);
      await phone.tid('chat-input').fill('Hose line ready on east side');
      let sent = true;
      try {
        await send.click({ timeout: 3000 });
      } catch {
        sent = false;
      }
      const got = sent ? await until(async () => (await owner.messages()).some((m) => m.text.includes('Hose line')), 5000) : null;
      s.check('FR-4.2', 'a message typed on the phone reaches the owner', !!got, sent ? '' : 'Send button could not be tapped');
      await phone.shot('chat');
    },
  },
  {
    id: 'L1-e2e-journey',
    title: 'Whole journey: start, invite, join, work, end, review',
    level: 1,
    category: 'End-to-end workflow',
    reqs: ['FR-1.1', 'FR-1.2', 'FR-1.3', 'FR-1.5', 'FR-4.2', 'FR-5.2', 'FR-5.3'],
    async run(s) {
      const owner = await s.actor('Olivia');
      const url = await s.startIncident(owner, 'Journey');
      s.check('FR-1.2', 'the invite link is long enough to be hard to guess', url.split('/app/i/')[1].length >= 24, url);
      const guest = await s.actor('Gabe');
      await guest.openJoin(url);
      await guest.join('police');
      await owner.send('Police are at the gate');
      await until(async () => (await guest.tab('chat'), (await guest.messages()).length > 0), 5000);
      s.check('FR-4.2', 'guest receives the owner\u2019s message', (await guest.messages()).some((m) => m.text === 'Police are at the gate'));
      await owner.tab('map');
      await owner.drawArea('No-go north');
      const sees = await until(async () => (await guest.markers()).length === 1, 5000);
      s.check('FR-4.3', 'the area drawn by the owner shows up for the guest', !!sees);
      await owner.tid('btn-end').click();
      await owner.tid('end-confirm-yes').click();
      const ended = await until(async () => await guest.page.getByTestId('ended-screen').isVisible(), 6000);
      s.check('FR-1.5', 'guest is taken to an "incident ended" screen within seconds', !!ended);
      const open = owner.page.getByTestId('open-review');
      await open.waitFor({ timeout: 6000 });
      await open.click();
      await owner.page.waitForSelector('[data-testid=review-summary]', { timeout: 10000 });
      const integrity = (await owner.tid('integrity').textContent()) ?? '';
      s.check('FR-5.3', 'the record shows as verified and unaltered', /verified/i.test(integrity) && !/FAILED/.test(integrity), integrity);
      const rows = await owner.page.$$eval('[data-testid=review-row]', (r) => r.map((x) => x.textContent ?? ''));
      s.check('FR-5.2', 'the review lists who joined, what was said and the end', rows.some((r) => /Gabe joined/.test(r)) && rows.some((r) => /Police are at the gate/.test(r)) && rows.some((r) => /ended the incident/.test(r)), `${rows.length} rows`);
      await owner.shot('review');
    },
  },
  {
    id: 'L1-a11y-basics',
    title: 'Controls have names and the page has a usable structure',
    level: 3,
    category: 'Accessibility',
    reqs: ['§8.2'],
    async run(s) {
      const owner = await s.actor('Olivia');
      await s.startIncident(owner, 'A11y');
      await owner.page.mouse.click(5, 5);
      await owner.page.keyboard.press('Tab');
      const focused = await owner.page.evaluate(() => document.activeElement?.tagName);
      s.check('§8.2', 'keyboard focus moves to a control with Tab', focused !== 'BODY', String(focused));
      for (const t of ['drone', 'chat', 'people', 'log'] as const) {
        await owner.tab(t);
        const unnamed = await owner.page.evaluate(() => {
          const bad: string[] = [];
          for (const el of document.querySelectorAll('.room button, .room input, .room select')) {
            const e = el as HTMLElement;
            if (e.offsetParent === null || (e as HTMLInputElement).type === 'hidden' || (e as HTMLInputElement).hidden) continue;
            const input = e as HTMLInputElement;
            const named = (e.getAttribute('aria-label') || e.textContent || input.placeholder || e.getAttribute('title') || '').trim() || (input.labels && input.labels.length > 0) || !!e.closest('label');
            if (!named) bad.push(`${e.tagName.toLowerCase()}[${e.getAttribute('data-testid') ?? ''}]`);
          }
          return bad;
        });
        s.check('§8.2', `every visible control on the ${t} tab has an accessible name`, unnamed.length === 0, unnamed.join(', '));
      }
      const lang = await owner.page.evaluate(() => document.documentElement.lang);
      s.check('§8.2', 'page declares a language', !!lang, lang);
    },
  },
];
