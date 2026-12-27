import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('shots', { recursive: true });

// A small MIDI file (format 0, 480 ppq): a looping melody so the roll has notes behind the hint.
function midiBytes() {
  const vlq = (n) => { const out = [n & 0x7f]; while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80); return out; };
  const pitches = [60, 64, 67, 72, 71, 67, 64, 62, 60, 65, 69, 72, 70, 67, 65, 64];
  const ev = [];
  for (let bar = 0; bar < 2; bar++) for (const p of pitches) { ev.push(...vlq(0), 0x90, p, 96, ...vlq(220), 0x80, p, 0, ...vlq(20)); }
  ev.push(0, 0xff, 0x2f, 0);
  const len = ev.length;
  return [0x4d,0x54,0x68,0x64,0,0,0,6,0,0,0,1,0x01,0xe0, 0x4d,0x54,0x72,0x6b,(len>>>24)&255,(len>>>16)&255,(len>>>8)&255,len&255, ...ev];
}
const bytes = midiBytes();

const fire = (page, where, type, withMidi) => page.evaluate(({ where, type, bytes, withMidi }) => {
  const find = (sel) => document.querySelector('maddie-editor').shadowRoot.querySelector(sel);
  const el = where === 'body' ? document.body : find('maddie-piano-roll');
  const dt = new DataTransfer();
  dt.items.add(new File([new Uint8Array(withMidi ? bytes : [0])], 'Riff.mid', { type: 'audio/midi' }));
  el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
}, { where, type, bytes, withMidi });

const browser = await chromium.launch();
const log = [];
for (const [name, port] of [['before', 4001], ['after', 4002]]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`http://localhost:${port}/`);
  await page.waitForSelector('maddie-editor');
  await page.waitForTimeout(3000);
  // The roll handling the drag itself (as when the app's page-wide drop handling isn't taking it).
  await page.evaluate(() => { document.querySelector('maddie-drop-zone').projects = undefined; });
  // 1) A normal MIDI drop on the roll, so there are notes.
  await fire(page, 'roll', 'dragenter', false);
  await fire(page, 'roll', 'dragover', false);
  await fire(page, 'roll', 'drop', true);
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape').catch(() => {});
  // 2) A second drag: two enters (an inner move whose dragleave was lost), one leave, dropped outside the roll.
  await fire(page, 'roll', 'dragenter', false);
  await fire(page, 'roll', 'dragenter', false);
  await fire(page, 'roll', 'dragover', false);
  await fire(page, 'roll', 'dragleave', false);
  await fire(page, 'body', 'drop', false);
  await page.waitForTimeout(1500);
  const dropping = await page.evaluate(() => document.querySelector('maddie-editor').shadowRoot.querySelector('maddie-piano-roll').hasAttribute('dropping'));
  log.push(`${name}: dropping=${dropping}`);
  await page.screenshot({ path: `shots/${name}.png` });
  await page.close();
}
writeFileSync('shots/result.txt', log.join('\n') + '\n');
await browser.close();
