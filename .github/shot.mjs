import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
mkdirSync('shots', { recursive: true });
const browser = await chromium.launch();
for (const [name, port] of [['before', 4001], ['after', 4002]]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`http://localhost:${port}/`);
  await page.waitForSelector('maddie-editor');
  await page.waitForTimeout(4000);
  await page.screenshot({ path: `shots/${name}.png` });
  await page.close();
}
await browser.close();
