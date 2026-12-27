import type { Browser, CDPSession, Page } from '@playwright/test';
import { test } from './fixtures/maddie';

// TEMPORARY profiling probe. Prints where the main thread spends its time
// during playback and interaction, with the CPU slowed 4x like an older PC.

type ProfileNode = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; hitCount?: number };
type Profile = { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[]; startTime: number; endTime: number };

const summarize = (label: string, profile: Profile) => {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map<string, number>();
  let total = 0;
  profile.samples.forEach((id, i) => {
    const dt = profile.timeDeltas[i] ?? 0;
    const node = byId.get(id);
    if (!node) return;
    const { functionName, url, lineNumber } = node.callFrame;
    const file = url.split('/').slice(-2).join('/').split('?')[0];
    const key = `${functionName || '(anon)'} ${file}:${lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + dt);
    total += dt;
  });
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 35);
  return [`== ${label}: ${(total / 1000).toFixed(0)}ms sampled`, ...top.map(([k, us]) => `${(us / 1000).toFixed(1).padStart(8)}ms ${((100 * us) / total).toFixed(1).padStart(5)}% ${k}`)].join('\n');
};


type TraceEvent = { name: string; ph: string; dur?: number; pid: number; tid: number; args?: { name?: string; data?: Record<string, unknown>; elementCount?: number } };

const traced = async (browser: Browser, page: Page, label: string, run: () => Promise<void>) => {
  await browser.startTracing(page, { categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.invalidationTracking', 'v8'] });
  await run();
  const buf = await browser.stopTracing();
  const events = (JSON.parse(buf.toString()).traceEvents ?? JSON.parse(buf.toString())) as TraceEvent[];
  const main = events.find((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain' && events.some((x) => x.pid === e.pid && x.name === 'FireAnimationFrame'));
  const onMain = events.filter((e) => main && e.pid === main.pid && e.tid === main.tid);
  const sums = new Map<string, [number, number]>();
  for (const e of onMain) {
    if (e.ph !== 'X' || !e.dur) continue;
    const cur = sums.get(e.name) ?? [0, 0];
    sums.set(e.name, [cur[0] + e.dur, cur[1] + 1]);
  }
  const top = [...sums.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 30)
    .map(([n, [d, c]]) => `${(d / 1000).toFixed(1).padStart(8)}ms x${String(c).padStart(5)} ${n}`);
  const inval = new Map<string, number>();
  for (const e of onMain) {
    if (!e.name.endsWith('InvalidationTracking')) continue;
    const d = (e.args?.data ?? {}) as Record<string, unknown>;
    const key = `${e.name.replace('InvalidationTracking', '')} ${String(d.nodeName ?? '')} ${String(d.reason ?? d.changedAttribute ?? d.changedId ?? d.changedClass ?? d.changedPseudo ?? '')}`;
    inval.set(key, (inval.get(key) ?? 0) + 1);
  }
  const topInval = [...inval.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => `${String(n).padStart(6)} ${k}`);
  let styleElements = 0;
  for (const e of onMain) if (e.name === 'UpdateLayoutTree') styleElements += Number((e.args as { elementCount?: number } | undefined)?.elementCount ?? (e.args?.data as { elementCount?: number } | undefined)?.elementCount ?? 0);
  return [`== TRACE ${label} (style recalc elements total ${styleElements})`, ...top, '-- invalidations', ...topInval].join('\n');
};

const frameStats = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __frames: number[]; __long: number[] };
  const f = w.__frames.slice(1);
  const sorted = [...f].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.floor(sorted.length * p)] ?? 0;
  const out = `frames ${f.length}, median ${pct(0.5).toFixed(1)}ms, p95 ${pct(0.95).toFixed(1)}ms, max ${(sorted.at(-1) ?? 0).toFixed(1)}ms; long tasks ${w.__long.length}, total ${w.__long.reduce((a, b) => a + b, 0).toFixed(0)}ms`;
  w.__frames = [];
  w.__long = [];
  return out;
});

const profiled = async (cdp: CDPSession, label: string, page: Page, run: () => Promise<void>) => {
  await cdp.send('Profiler.start');
  await run();
  const { profile } = (await cdp.send('Profiler.stop')) as unknown as { profile: Profile };
  return `${summarize(label, profile)}\n${label} ${await frameStats(page)}`;
};

test('perf probe', async ({ maddie, mockApi, browser }, testInfo) => {
  test.setTimeout(120_000);
  void mockApi;
  const { page } = maddie;
  await page.setViewportSize({ width: 1600, height: 900 });
  await maddie.goto('/');
  const demo = page.getByRole('button', { name: 'Load demo song' });
  if (await demo.isVisible().catch(() => false)) await demo.click();
  await page.waitForTimeout(1500);

  await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __long: number[] };
    w.__frames = [];
    w.__long = [];
    let last = performance.now();
    const loop = (now: number) => {
      w.__frames.push(now - last);
      last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    new PerformanceObserver((list) => list.getEntries().forEach((e) => w.__long.push(e.duration))).observe({ type: 'longtask', buffered: false });
  });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  const reports: string[] = [];
  const roll = page.locator('maddie-piano-roll').first();
  const box = (await roll.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  reports.push(await profiled(cdp, 'IDLE', page, () => page.waitForTimeout(2000)));
  reports.push(await traced(browser, page, 'IDLE', () => page.waitForTimeout(2000)));

  await page.locator('maddie-ruler').first().click({ position: { x: 20, y: 10 } });
  await page.evaluate(() => {
    const ed = (document.querySelector('maddie-editor') as unknown as { editor: { transport: { setStartGate(g: null): void; play(t?: number): Promise<void> } } }).editor;
    ed.transport.setStartGate(null);
    const t = ed.transport as unknown as { setLoop(l: object): void };
    t.setLoop({ start: 0, end: 960 * 16, enabled: true });
    void ed.transport.play(0);
  });
  reports.push(await profiled(cdp, 'PLAYING', page, () => page.waitForTimeout(5000)));
  reports.push(await traced(browser, page, 'PLAYING', () => page.waitForTimeout(3000)));

  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.waitForTimeout(1300);
  console.log('PLAYING AT SHOT', await page.evaluate(() => (document.querySelector('maddie-editor') as unknown as { editor: { transport: { playing: boolean } } }).editor.transport.playing));
  const shotPlaying = (await page.screenshot({ type: 'jpeg', quality: 70 })).toString('base64');
  void testInfo;
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  reports.push(await profiled(cdp, 'PLAYING+HOVER', page, async () => {
    for (let i = 0; i < 60; i++) await page.mouse.move(cx + Math.sin(i / 5) * 300, cy + Math.cos(i / 7) * 150);
  }));

  await page.keyboard.press('Space');
  await page.waitForTimeout(300);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const shotStopped = (await page.screenshot({ type: 'jpeg', quality: 70 })).toString('base64');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  reports.push(await profiled(cdp, 'WHEEL SCROLL', page, async () => {
    await page.mouse.move(cx, cy);
    for (let i = 0; i < 30; i++) {
      await page.mouse.wheel(0, i % 2 ? 120 : -120);
      await page.waitForTimeout(16);
    }
  }));

  reports.push(await profiled(cdp, 'HOVER STOPPED', page, async () => {
    for (let i = 0; i < 60; i++) await page.mouse.move(cx + Math.sin(i / 5) * 300, cy + Math.cos(i / 7) * 150);
  }));

  const counts = await page.evaluate(() => ({
    elements: document.querySelectorAll('*').length,
    zest: [...document.querySelectorAll('*')].filter((e) => e.tagName.startsWith('Z-')).length,
    dpr: devicePixelRatio,
  }));
  const chunk = (label: string, b64: string) => b64.match(/.{1,8000}/g)!.map((part, i) => `SHOT ${label} ${i} ${part}`).join('\n');
  console.log(chunk('playing', shotPlaying));
  console.log(chunk('stopped', shotStopped));
  throw new Error(`PERF REPORT ${JSON.stringify(counts)}\n${reports.join('\n\n')}`);
});
