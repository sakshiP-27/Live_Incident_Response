import { writeFileSync, mkdirSync } from 'node:fs';
import { jget, jpost } from './lib/api.js';
import { runSuite } from './run.js';

/**
 * Answer key, used ONLY here to score the tester after the fact.
 * The test suite itself never reads the bug list: it tests the product as a whole.
 */
const EXPECTED: Record<string, string[]> = {
  'double-join': ['L1-join-once'],
  'stale-looks-live': ['L2-telemetry-stale-honest'],
  'video-switch-mismatch': ['L2-video-switch'],
  'video-frozen-live': ['L2-video-freeze-honest'],
  'telemetry-wrong-drone': ['L2-drone-position-truth'],
  'marker-latlng-swap': ['L3-marker-sync'],
  'reconnect-duplicates': ['L3-network-recovery'],
  'ended-still-open': ['L3-incident-end-closes-access'],
  'audit-wrong-actor': ['L3-audit-record'],
  'late-join-no-history': ['L3-late-joiner-catch-up'],
  'presence-never-offline': ['L3-network-recovery', 'L3-people-locations'],
  'urgent-no-receipts': ['L3-urgent-receipts'],
  'closed-accepts-writes': ['L3-incident-end-closes-access'],
  'weak-token': ['L3-access-isolation', 'L1-e2e-journey'],
  'mobile-send-hidden': ['L1-phone-usable'],
};

const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const bugs = (only.length ? only : Object.keys(EXPECTED)).filter((b) => b in EXPECTED);
mkdirSync('reports', { recursive: true });

const rows: string[] = ['| Injected bug (hidden from tester) | Tester verdict | Scenarios that failed | Caught as expected |', '|---|---|---|---|'];
let caught = 0;

console.log('== baseline: no bug switched on ==');
await jpost('/api/bugs', { active: [] });
const base = await runSuite({ label: 'matrix-baseline' });
const baseBad = base.filter((r) => r.status !== 'pass').map((r) => r.id);
rows.unshift(`Baseline with no bug: ${baseBad.length ? `UNHEALTHY, false alarms: ${baseBad.join(', ')}` : 'HEALTHY, no false alarms'}`, '');

for (const bug of bugs) {
  console.log(`\n== bug on: ${bug} ==`);
  await jpost('/api/bugs', { active: [bug] });
  const res = await runSuite({ label: `matrix-${bug}` });
  const failed = res.filter((r) => r.status !== 'pass').map((r) => r.id);
  const hit = EXPECTED[bug].some((e) => failed.includes(e));
  const extra = failed.filter((f) => !EXPECTED[bug].includes(f));
  if (hit) caught++;
  rows.push(`| ${bug} | ${failed.length ? 'UNHEALTHY' : 'HEALTHY'} | ${failed.join(', ') || '-'}${extra.length ? ` (also: ${extra.join(', ')})` : ''} | ${hit ? 'yes' : '**NO**'} |`);
  writeFileSync('reports/matrix.md', `${rows.join('\n')}\n\nCaught ${caught} of ${bugs.indexOf(bug) + 1} so far.\n`);
}
await jpost('/api/bugs', { active: [] });
rows.push('', `Caught ${caught} of ${bugs.length} injected bugs. Baseline false alarms: ${baseBad.length}.`);
writeFileSync('reports/matrix.md', rows.join('\n'));
console.log('\n' + rows.join('\n'));
