import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { BASE, createIncident, until, sleep, type Created } from './api.js';

export interface Check {
  req: string;
  desc: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioResult {
  id: string;
  title: string;
  level: 1 | 2 | 3;
  category: string;
  reqs: string[];
  status: 'pass' | 'fail' | 'error';
  flaky: boolean;
  checks: Check[];
  steps: string[];
  evidence: string[];
  error?: string;
  ms: number;
}

export interface Scenario {
  id: string;
  title: string;
  level: 1 | 2 | 3;
  category: string;
  /** Requirement ids from the product requirements this scenario checks. */
  reqs: string[];
  /** Scenarios that inject simulator-wide faults must not overlap with others. */
  exclusive?: boolean;
  run: (s: Ctx) => Promise<void>;
}

export class Actor {
  logs: string[] = [];
  constructor(readonly name: string, readonly ctx: BrowserContext, readonly page: Page, private scenario: Ctx) {
    page.on('pageerror', (e) => this.logs.push(`pageerror: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/favicon|tile\.openstreetmap|arcgisonline|ERR_INTERNET|Failed to load resource/.test(m.text()) && this.logs.push(`console.error: ${m.text()}`));
  }

  tid(id: string) {
    return this.page.getByTestId(id);
  }

  async openJoin(url: string) {
    this.scenario.step(`${this.name}: opens ${url.replace(BASE, '')}`);
    await this.page.goto(url);
  }

  /** Fill the join form and click Join once. */
  async join(role = 'other', clicks = 1) {
    this.scenario.step(`${this.name}: joins as "${this.name}" (${role}), clicks Join ${clicks}x`);
    await this.tid('join-name').fill(this.name);
    await this.tid('join-role').selectOption(role);
    if (clicks === 1) await this.tid('join-button').click();
    else await this.tid('join-button').dblclick();
    await this.page.waitForSelector('[data-testid=room],[data-testid=ended-screen]', { timeout: 15000 });
    await this.tid('conn-badge').waitFor();
    await this.page.waitForFunction(() => document.querySelector('[data-testid=conn-badge]')?.textContent?.startsWith('connected'), null, { timeout: 15000 });
    await this.closeModal();
  }

  async closeModal() {
    const b = this.page.getByTestId('briefing-close');
    if (await b.isVisible().catch(() => false)) await b.click();
  }

  async tab(name: 'map' | 'drone' | 'chat' | 'people' | 'log') {
    this.scenario.step(`${this.name}: opens the ${name} tab`);
    const t = this.tid(`tab-${name}`);
    // on a desktop screen the map is always visible and has no tab of its own
    if (name === 'map' && !(await t.isVisible())) return;
    await t.click();
  }

  async roster(): Promise<{ id: string; name: string; status: string }[]> {
    return this.page.$$eval('[data-testid=people-list] .person', (rows) => rows.map((r) => ({ id: (r as HTMLElement).dataset.id!, name: (r as HTMLElement).dataset.name!, status: (r as HTMLElement).dataset.status! })));
  }

  async messages(): Promise<{ id: string; text: string; from: string; receipts: string }[]> {
    return this.page.$$eval('[data-testid=chat-list] [data-testid=msg]', (els) =>
      els.map((e) => ({
        id: (e as HTMLElement).dataset.id!,
        text: e.querySelector('[data-testid=msg-text]')?.textContent ?? '',
        from: e.querySelector('[data-testid=msg-from]')?.textContent ?? '',
        receipts: e.querySelector('[data-testid=msg-receipts]')?.textContent ?? '',
      })),
    );
  }

  async send(text: string, opts: { urgent?: boolean; to?: string } = {}) {
    this.scenario.step(`${this.name}: sends ${opts.urgent ? 'URGENT ' : ''}message "${text}"${opts.to ? ` to ${opts.to}` : ''}`);
    await this.tab('chat');
    if (opts.to) await this.tid('chat-to').selectOption({ label: opts.to });
    await this.tid('chat-input').fill(text);
    if (opts.urgent) await this.tid('chat-urgent').check();
    await this.tid('chat-send').click();
  }

  async markers(): Promise<{ id: string; coords: string; kind: string }[]> {
    return this.page.$$eval('[data-testid^="marker-mk_"]', (els) => els.map((e) => ({ id: e.getAttribute('data-testid')!, coords: e.getAttribute('data-coords') ?? '', kind: e.getAttribute('data-kind') ?? '' })));
  }

  /** Draw an area on the map by tapping three points, then save it with a name. */
  async drawArea(label: string, kind = 'nogo', replacesExisting = false) {
    this.scenario.step(`${this.name}: draws an area "${label}"`);
    await this.tab('map');
    await this.tid('tool-area').click();
    const box = (await this.page.locator('#map').boundingBox())!;
    for (const [fx, fy] of [[0.3, 0.3], [0.55, 0.3], [0.45, 0.55]]) await this.page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    await this.tid('draw-done').click();
    await this.tid('marker-kind').selectOption(kind);
    await this.tid('marker-label').fill(label);
    if (replacesExisting) await this.tid('marker-replaces').selectOption({ index: 1 });
    await this.tid('marker-save').click();
  }

  async dronePos(id: string): Promise<{ lat: number; lng: number; fresh: string } | null> {
    return this.page.evaluate((droneId) => {
      const el = document.querySelector(`[data-testid=drone-marker-${droneId}]`);
      if (!el) return null;
      return { lat: Number(el.getAttribute('data-lat')), lng: Number(el.getAttribute('data-lng')), fresh: el.getAttribute('data-fresh') ?? '' };
    }, id);
  }

  async state(testid: string): Promise<string | null> {
    return this.page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`)?.getAttribute('data-state') ?? null, testid);
  }

  async shot(name: string): Promise<string> {
    return this.scenario.shot(this, name);
  }
}

export class Ctx {
  checks: Check[] = [];
  steps: string[] = [];
  evidence: string[] = [];
  actors: Actor[] = [];
  contexts: BrowserContext[] = [];
  incident?: Created;
  private t0 = Date.now();
  constructor(readonly browser: Browser, readonly dir: string, readonly scenario: Scenario) {
    mkdirSync(dir, { recursive: true });
  }

  step(msg: string) {
    this.steps.push(`+${((Date.now() - this.t0) / 1000).toFixed(1)}s ${msg}`);
  }

  check(req: string, desc: string, ok: boolean, detail = '') {
    this.checks.push({ req, desc, ok, detail });
    this.step(`${ok ? 'CHECK ok  ' : 'CHECK FAIL'} [${req}] ${desc}${detail ? ` (${detail})` : ''}`);
  }

  async actor(name: string, opts: { mobile?: boolean; geo?: { lat: number; lng: number } | null } = {}): Promise<Actor> {
    const ctx = await this.browser.newContext({
      viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: !!opts.mobile,
      hasTouch: !!opts.mobile,
      deviceScaleFactor: opts.mobile ? 2 : 1,
      geolocation: opts.geo === null ? undefined : { latitude: opts.geo?.lat ?? 18.5615, longitude: opts.geo?.lng ?? 73.695 },
      permissions: opts.geo === null ? [] : ['geolocation'],
    });
    await ctx.tracing.start({ screenshots: true, snapshots: true });
    this.contexts.push(ctx);
    const page = await ctx.newPage();
    const a = new Actor(name, ctx, page, this);
    this.actors.push(a);
    return a;
  }

  /** Start an incident the way the owner does: through the page. */
  async startIncident(owner: Actor, name = 'QA incident'): Promise<string> {
    this.step(`${owner.name}: starts incident "${name}" from the landing page`);
    await owner.page.goto(`${BASE}/app/`);
    await owner.tid('start-name').fill(name);
    await owner.tid('start-owner').fill(owner.name);
    await owner.tid('start-submit').click();
    await owner.page.waitForSelector('[data-testid=room]', { timeout: 20000 });
    await owner.page.waitForFunction(() => document.querySelector('[data-testid=conn-badge]')?.textContent?.startsWith('connected'), null, { timeout: 15000 });
    const url = owner.page.url();
    const token = decodeURIComponent(url.split('/app/i/')[1]);
    const ownerKey = await owner.page.evaluate((t) => localStorage.getItem(`ir.owner.${t}`), token);
    this.incident = { id: '', joinToken: token, ownerKey: ownerKey ?? '', joinUrl: url };
    return url;
  }

  /** The owner's record, via the API with the owner key (what a reviewer would use). */
  async incidentId(owner: Actor): Promise<string> {
    return (await owner.page.evaluate(() => (window as any).__room.S.state.incident.id)) as string;
  }

  async shot(a: Actor, name: string): Promise<string> {
    const file = join(this.dir, `${this.scenario.id}-${a.name.replace(/\W+/g, '_')}-${name}.png`);
    await a.page.screenshot({ path: file }).catch(() => undefined);
    this.evidence.push(file);
    return file;
  }

  async finish(failed: boolean) {
    for (const a of this.actors) {
      if (failed) await this.shot(a, 'final');
      if (a.logs.length) this.step(`${a.name} browser errors: ${a.logs.slice(0, 5).join(' | ')}`);
    }
    for (const [i, c] of this.contexts.entries()) {
      if (failed) {
        const p = join(this.dir, `${this.scenario.id}-trace-${i}.zip`);
        await c.tracing.stop({ path: p }).catch(() => undefined);
        this.evidence.push(p);
      } else await c.tracing.stop().catch(() => undefined);
      await c.close().catch(() => undefined);
    }
    // uncaught JS errors in any browser are a defect by themselves
    const errs = this.actors.flatMap((a) => a.logs.filter((l) => l.startsWith('pageerror')));
    if (errs.length) this.check('NFR', 'no uncaught JavaScript errors in any browser', false, errs[0]);
  }
}

export { until, sleep };
export function writeJson(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2));
}
