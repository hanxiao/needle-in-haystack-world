// Shared browser launcher for the player harness.
import puppeteer from 'puppeteer-core';
import { existsSync, readdirSync } from 'node:fs';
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
  throw new Error('no chrome found; set CHROME_PATH');
}

export const VIEW = { width: 1920, height: 1080 };

export async function openGame(url = 'http://127.0.0.1:4173/', opts = {}) {
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: opts.headless ?? true,
    args: [
      '--no-sandbox', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=metal',
      '--enable-gpu', `--window-size=${VIEW.width},${VIEW.height}`, '--hide-scrollbars',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    ],
    defaultViewport: { ...VIEW, deviceScaleFactor: 1 },
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') logs.push(`[console] ${m.text()}`); });
  await page.goto(url, { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction('window.__PLAYER__ && window.__PLAYER__.ready === true', { timeout: 60000 });
  await new Promise((r) => setTimeout(r, 800));
  return { browser, page, logs };
}
