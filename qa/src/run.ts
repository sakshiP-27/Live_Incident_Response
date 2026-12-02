import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { sim } from './lib/api.js';
import { Ctx, type Scenario, type ScenarioResult } from './lib/harness.js';
import { level1 } from './scenarios/level1.js';
import { level2 } from './scenarios/level2.js';
import { level3 } from './scenarios/level3.js';
import { extra, soak } from './scenarios/extra.js';

export const ALL: Scenario[] = [...level1, ...level2, ...level3, ...extra, ...(process.env.SOAK_SEC ? soak : [])];

async function runOnce(browser: Browser, sc: Scenario, dir: string): Promise<ScenarioResult> {
  const t0 = Date.now();
  const ctx = new Ctx(browser, dir, sc);
  let error: string | undefined;
  try {
    await Promise.race([sc.run(ctx), new Promise((_, rej) => setTimeout(() => rej(new Error('scenario timed out after 150 s')), 150000))]);
  } catch (e) {
    error = (e as Error).message.split('\n')[0];
    ctx.step(`ERROR ${error}`);
  }
  const preFail = !!error || ctx.checks.some((c) => !c.ok);
  await ctx.finish(preFail);
  const failed = !!error || ctx.checks.some((c) => !c.ok);
  return {
    id: sc.id, title: sc.title, level: sc.level, category: sc.category, reqs: sc.reqs,
    status: error ? 'error' : failed ? 'fail' : 'pass', flaky: false,
    checks: ctx.checks, steps: ctx.steps, evidence: ctx.evidence, error, ms: Date.now() - t0,
  };
}

/** A failure must repeat to count. A pass on the second try is reported as flaky, not hidden. */
async function runScenario(browser: Browser, sc: Scenario, dir: string): Promise<ScenarioResult> {
  const first = await runOnce(browser, sc, join(dir, 'attempt1'));
  if (first.status === 'pass') return first;
  console.log(`  ↻ ${sc.id} failed once, retrying to rule out flakiness`);
  const second = await runOnce(browser, sc, join(dir, 'attempt2'));
  if (second.status === 'pass') return { ...second, flaky: true };
  return second;
}

export async function runSuite(opts: { label: string; only?: string[]; concurrency?: number; outDir?: string }) {
  const dir = join(opts.outDir ?? 'reports', opts.label);
  mkdirSync(dir, { recursive: true });
  const list = ALL.filter((s) => !opts.only?.length || opts.only.some((o) => s.id.includes(o)));
  await sim.clearFaults().catch(() => undefined);
  await sim.reset().catch(() => undefined);
  const browser = await chromium.launch({ args: ['--enable-precise-memory-info'] });
  const results: ScenarioResult[] = [];
  const log = (r: ScenarioResult) => console.log(`  ${r.status === 'pass' ? (r.flaky ? '~' : '✓') : '✗'} ${r.id}  ${(r.ms / 1000).toFixed(0)}s${r.status !== 'pass' ? '  ' + (r.error ?? r.checks.filter((c) => !c.ok).map((c) => c.desc).join(' | ')).slice(0, 160) : ''}`);
  const parallel = list.filter((s) => !s.exclusive);
  const serial = list.filter((s) => s.exclusive);
  const queue = [...parallel];
  const workers = Array.from({ length: opts.concurrency ?? 4 }, async () => {
    while (queue.length) {
      const sc = queue.shift()!;
      const r = await runScenario(browser, sc, join(dir, sc.id));
      results.push(r);
      log(r);
    }
  });
  await Promise.all(workers);
  for (const sc of serial) {
    await sim.clearFaults().catch(() => undefined);
    const r = await runScenario(browser, sc, join(dir, sc.id));
    await sim.clearFaults().catch(() => undefined);
    await sim.reset().catch(() => undefined);
    results.push(r);
    log(r);
  }
  await browser.close();
  results.sort((a, b) => a.id.localeCompare(b.id));
  writeFileSync(join(dir, 'results.json'), JSON.stringify(results, null, 2));
  writeFileSync(join(dir, 'report.md'), markdown(opts.label, results));
  return results;
}

export function markdown(label: string, results: ScenarioResult[]): string {
  const fails = results.filter((r) => r.status !== 'pass');
  const lines = [`# QA run: ${label}`, '', `Verdict: **${fails.length ? `UNHEALTHY (${fails.length} of ${results.length} scenarios failed)` : 'HEALTHY'}**`, '', '| Level | Category | Scenario | Result |', '|---|---|---|---|'];
  for (const r of results) lines.push(`| L${r.level} | ${r.category} | ${r.id} | ${r.status === 'pass' ? (r.flaky ? 'pass (flaky)' : 'pass') : 'FAIL'} |`);
  for (const r of fails) {
    lines.push('', `## ${r.id}: ${r.title}`, '', r.error ? `Error: ${r.error}` : '', '', 'Failed checks:');
    for (const c of r.checks.filter((c) => !c.ok)) lines.push(`- [${c.req}] ${c.desc}${c.detail ? `. Evidence: ${c.detail}` : ''}`);
    lines.push('', 'Steps to reproduce:', ...r.steps.map((s) => `    ${s}`), '', 'Evidence files:', ...r.evidence.map((e) => `- ${e}`));
  }
  return lines.join('\n');
}

if (process.argv[1]?.endsWith('run.ts')) {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const label = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  console.log(`QA run "${label}" against ${process.env.BASE_URL ?? 'http://localhost:4000'}`);
  const res = await runSuite({ label, only });
  const bad = res.filter((r) => r.status !== 'pass').length;
  console.log(bad ? `\nUNHEALTHY: ${bad} scenario(s) failed. See reports/${label}/report.md` : `\nHEALTHY: all ${res.length} scenarios passed.`);
  process.exit(bad ? 1 : 0);
}
