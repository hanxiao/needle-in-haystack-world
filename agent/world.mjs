// Opens the built single-file world (dist/index.html) in headless Chromium and exposes
// only the robot's honest senses and controls, plus CDP screencast for recording.
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORLD = join(HERE, '..', 'dist', 'index.html');

export const VIEW = { width: 1920, height: 1080 };

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  const cache = join(homedir(), '.cache/puppeteer/chrome');
  if (existsSync(cache)) {
    const dir = readdirSync(cache).sort().pop();
    const p = join(cache, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(p)) return p;
  }
  throw new Error('no Chrome found: set CHROME_PATH');
}

function serveWorld() {
  if (!existsSync(WORLD)) {
    throw new Error(`missing ${WORLD} — run "npm run build" first`);
  }
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const body = await readFile(WORLD);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(body);
      } catch (e) {
        res.writeHead(500).end(String(e));
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

export async function openWorld(opts = {}) {
  const { server, url } = await serveWorld();
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: opts.headless ?? true,
    args: [
      '--no-sandbox', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=metal',
      '--enable-gpu', `--window-size=${VIEW.width},${VIEW.height}`, '--hide-scrollbars',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required',
    ],
    defaultViewport: { ...VIEW, deviceScaleFactor: 1 },
  });
  const page = await browser.newPage();
  const cdp = await page.createCDPSession();
  const errors = [];
  let streamCb = null;
  let streamActive = false;
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (streamCb) streamCb(data, metadata);
  });
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(url, { waitUntil: 'networkidle0', timeout: 90000 });
  await page.waitForFunction('window.__PLAYER__ && window.__PLAYER__.ready === true', { timeout: 90000 });
  await new Promise((r) => setTimeout(r, 700));

  await page.evaluate(() => {
    window.__DIRECTOR__.cinema(true);
  });
  await new Promise((r) => setTimeout(r, 400));

  return {
    page,
    errors,
    async observation() {
      return page.evaluate(() => window.__PLAYER__.observe());
    },
    async act(action) {
      return page.evaluate((a) => window.__PLAYER__.act(a), action);
    },
    async reset(episode) {
      await page.evaluate((e) => window.__DIRECTOR__.resetEpisode(e), episode || {});
    },
    async pose() {
      return page.evaluate(() => window.__DIRECTOR__.pose());
    },
    async objects() {
      return page.evaluate(() => window.__DIRECTOR__.objects());
    },
    async frame() {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 88, fromSurface: true });
      return data;
    },
    async startStream(onFrame) {
      streamCb = onFrame;
      if (!streamActive) {
        streamActive = true;
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 88,
          maxWidth: VIEW.width,
          maxHeight: VIEW.height,
          everyNthFrame: 1,
        });
      }
    },
    async stopStream() {
      streamCb = null;
      if (streamActive) {
        streamActive = false;
        await cdp.send('Page.stopScreencast').catch(() => {});
      }
    },
    async nextFrame() {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    },
    async caption(c) {
      return page.evaluate((x) => window.__DIRECTOR__.caption(x), c);
    },
    async thinking(step, text) {
      return page.evaluate(([s, t]) => window.__DIRECTOR__.thinking(s, t), [step, text]);
    },
    async clearThinking() {
      return page.evaluate(() => window.__DIRECTOR__.clearThinking());
    },
    async view(mode) {
      return page.evaluate((m) => window.__DIRECTOR__.view(m), mode);
    },
    async rooms() {
      return page.evaluate(() => window.__DIRECTOR__.rooms());
    },
    async close() {
      await browser.close();
      server.close();
    },
  };
}
