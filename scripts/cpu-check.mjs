// CPU check: opens the provisioned "CANsub CPU check" dashboard (10 panels, last 5 minutes)
// in Chromium and reports how busy the page's main thread is while the panels stream.
// Run the same check on two builds to compare them.
//
// Needs Grafana with this build and its provisioning (rebuild-grafana.bat) and a busy bus:
// the simulator with scripts/load_simulator.py (about 2000 frames/s on CAN1), or a CANsub.
//
//   node scripts/cpu-check.mjs [--warmup 60] [--measure 30] [--headed] [--profile]
//
// --profile also lists where the main thread spends its time (plugin vs. Grafana, top functions).
//
// GRAFANA_URL (default http://localhost:3000), GRAFANA_USER / GRAFANA_PASSWORD (default admin).
// The warm-up fills the buffer: query cost grows with the frames in the 5-minute window.
import { chromium } from '@playwright/test';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const grafana = process.env.GRAFANA_URL ?? 'http://localhost:3000';
const warmupS = arg('warmup', 60);
const measureS = arg('measure', 30);

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1600, height: 1000 } });
const login = await context.request.post(`${grafana}/login`, {
  data: { user: process.env.GRAFANA_USER ?? 'admin', password: process.env.GRAFANA_PASSWORD ?? 'admin' },
});
if (!login.ok()) {
  throw new Error(`Grafana login failed: HTTP ${login.status()}`);
}

const page = await context.newPage();
await page.goto(`${grafana}/d/cansub-cpu-check?orgId=1&from=now-5m&to=now&kiosk`);
const cdp = await context.newCDPSession(page);
await cdp.send('Performance.enable');
const metrics = async () => {
  const { metrics: list } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(list.map((m) => [m.name, m.value]));
};

console.log(`Warming up ${warmupS} s...`);
await page.waitForTimeout(warmupS * 1000);
const errors = await page.getByTestId('data-testid Panel status error').count();
const profile = process.argv.includes('--profile');
if (profile) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.start');
}
const start = await metrics();
await page.waitForTimeout(measureS * 1000);
const end = await metrics();

const seconds = end.Timestamp - start.Timestamp;
const percent = (name) => ((100 * (end[name] - start[name])) / seconds).toFixed(1);
console.log(
  `Main thread busy ${percent('TaskDuration')} % (scripts ${percent('ScriptDuration')} %, ` +
    `layout ${percent('LayoutDuration')} %) over ${seconds.toFixed(0)} s, after ${warmupS} s of data.` +
    (errors > 0 ? ` ${errors} panel(s) show an error: check the device.` : '')
);
if (profile) {
  const { profile: p } = await cdp.send('Profiler.stop');
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i = 0; i < p.samples.length; i++) {
    self.set(p.samples[i], (self.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0));
  }
  const total = p.endTime - p.startTime;
  const byFile = new Map();
  const byFunction = new Map();
  for (const [id, us] of self) {
    const { callFrame: f } = nodes.get(id);
    const file = f.url.includes('csselectronics-cansub-datasource')
      ? 'plugin'
      : f.url
        ? 'grafana'
        : f.functionName || '(native)';
    byFile.set(file, (byFile.get(file) ?? 0) + us);
    const name = `${f.functionName || '(anonymous)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
    byFunction.set(name, (byFunction.get(name) ?? 0) + us);
  }
  const pct = (us) => `${((100 * us) / total).toFixed(1)} %`;
  console.log(
    'Time by origin:',
    [...byFile]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${pct(v)}`)
      .join(', ')
  );
  console.log('Top functions:');
  for (const [name, us] of [...byFunction].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`  ${pct(us).padStart(7)}  ${name}`);
  }
}
await browser.close();
