// Probe: world inventory, rooms, fps, screenshot cost, vision sanity.
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const system = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (existsSync(system)) return system;
  const cache = join(homedir(), '.cache/puppeteer/chrome');
  if (existsSync(cache)) {
    const dir = readdirSync(cache).sort().pop();
    const p = join(cache, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(p)) return p;
  }
  throw new Error('no chrome found');
}

const url = process.argv[2] || 'http://127.0.0.1:4173/';
const W = Number(process.env.W || 1920);
const H = Number(process.env.H || 1080);

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: [
    '--no-sandbox', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=metal',
    '--enable-gpu', `--window-size=${W},${H}`, '--hide-scrollbars',
  ],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(url, { waitUntil: 'networkidle0', timeout: 60000 });
await page.waitForFunction('window.__APP__ && window.__APP__.ready === true', { timeout: 60000 });
await new Promise((r) => setTimeout(r, 2500));

const info = await page.evaluate(() => {
  const a = window.__APP__;
  const rooms = (a.world.rooms || []).map((r) => ({ id: r.id, label: r.label, center: r.center, bounds: r.bounds }));
  const objs = a.qa.objects();
  const byRoom = {};
  for (const o of objs) {
    const k = o.room || 'other';
    (byRoom[k] ||= []).push(o);
  }
  return {
    fps: a.fps, state: a.state(), rooms, count: objs.length,
    byRoom: Object.fromEntries(Object.entries(byRoom).map(([k, v]) => [k, v.length])),
    grabbable: objs.filter((o) => !o.static && o.mass <= 0.5).map((o) => `${o.name}@${o.room}:${o.pos.map((n) => n.toFixed(2))}`),
    heavy: objs.filter((o) => !o.static && o.mass > 0.5).map((o) => `${o.name}@${o.room}:${o.pos.map((n) => n.toFixed(2))}`),
    rooms_centers: rooms.map((r) => `${r.label} ${r.center.map((n) => n.toFixed(2))} x[${r.bounds.minX.toFixed(1)},${r.bounds.maxX.toFixed(1)}] z[${r.bounds.minZ.toFixed(1)},${r.bounds.maxZ.toFixed(1)}]`),
    hudRects: a.qa.hudRects(),
  };
});
console.log(JSON.stringify(info, null, 1).slice(0, 12000));

mkdirSync('.run', { recursive: true });
const t0 = Date.now();
for (let i = 0; i < 5; i++) await page.screenshot({ path: `.run/shot${i}.jpg`, type: 'jpeg', quality: 90 });
console.log('screenshot avg ms', (Date.now() - t0) / 5);
const fps2 = await page.evaluate(() => window.__APP__.fps);
console.log('fps after screenshots', fps2);
await browser.close();
