import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('shots', { recursive: true });

const log = [];
const browser = await chromium.launch();

// Off-grid notes: a little melody played loose, so quantizing visibly moves them.
const addLooseNotes = (page) => page.evaluate(() => {
  const ed = document.querySelector('maddie-editor').editor;
  const offsets = [70, -55, 90, -40, 35, -80, 60, -25, 85, -60, 45, -70, 30, -90, 65, -35];
  const pitches = [60, 64, 67, 72, 71, 67, 64, 62, 60, 65, 69, 72, 70, 67, 65, 64];
  const notes = pitches.map((pitch, i) => ({ pitch, start: Math.max(0, i * 480 + offsets[i]), duration: 300 + ((i * 37) % 130), velocity: 0.75 }));
  ed.setView({ grid: '1/8' });
  ed.commands.add(notes, { select: true });
  return ed.selection.size;
});
const starts = (page) => page.evaluate(() => document.querySelector('maddie-editor').editor.notes().map((n) => `${n.start}+${n.duration}`).join(' '));

for (const [name, port] of [['before', 4001], ['after', 4002]]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.on('pageerror', (e) => log.push(`${name} pageerror: ${e.message}`));
  await page.goto(`http://localhost:${port}/`);
  await page.waitForSelector('maddie-editor');
  await page.waitForTimeout(3000);
  for (const label of ['Close', 'Start fresh', 'Skip']) {
    const b = page.getByRole('button', { name: label, exact: true });
    if (await b.count()) await b.first().click().catch(() => {});
  }
  log.push(`${name}: selected ${await addLooseNotes(page)}`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `shots/${name}-loose.png` });
  await page.getByRole('button', { name: 'Quantize', exact: true }).first().click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `shots/${name}-panel.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  if (name === 'after') {
    // Ends only, then Ctrl+U.
    await page.evaluate(() => document.querySelector('maddie-editor').editor.setView({ quantizeStarts: true, quantizeEnds: true }));
    log.push(`${name} before ctrl+u: ${await starts(page)}`);
    await page.locator('maddie-editor').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.evaluate(() => document.querySelector('maddie-editor').editor.select(document.querySelector('maddie-editor').editor.notes().map((n) => n.id)));
    await page.locator('maddie-editor').press('Control+u');
    await page.waitForTimeout(800);
    log.push(`${name} after ctrl+u: ${await starts(page)}`);
    await page.screenshot({ path: `shots/after-ctrl-u.png` });
    await page.keyboard.press('?');
    await page.waitForTimeout(800);
    await page.screenshot({ path: `shots/after-shortcuts.png` });
  }
  await page.close();
}
writeFileSync('shots/result.txt', log.join('\n') + '\n');
await browser.close();
