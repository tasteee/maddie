import type { CDPSession, Page } from '@playwright/test';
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

test('perf probe', async ({ maddie, mockApi }) => {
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

  await page.locator('maddie-ruler').first().click({ position: { x: 20, y: 10 } });
  await page.evaluate(() => {
    const ed = (document.querySelector('maddie-editor') as unknown as { editor: { transport: { setStartGate(g: null): void; play(t?: number): Promise<void> } } }).editor;
    ed.transport.setStartGate(null);
    void ed.transport.play(0);
  });
  reports.push(await profiled(cdp, 'PLAYING', page, () => page.waitForTimeout(5000)));

  reports.push(await profiled(cdp, 'PLAYING+HOVER', page, async () => {
    for (let i = 0; i < 60; i++) await page.mouse.move(cx + Math.sin(i / 5) * 300, cy + Math.cos(i / 7) * 150);
  }));

  await page.keyboard.press('Space');
  await page.waitForTimeout(300);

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
  throw new Error(`PERF REPORT ${JSON.stringify(counts)}\n${reports.join('\n\n')}`);
});
