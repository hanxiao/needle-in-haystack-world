// Re-draw a card (title or end) into the tail frames of a finished run, then re-render.
import { readFileSync, writeFileSync } from 'node:fs';
import { openGame } from './lib.mjs';

const dir = process.argv[2] || '.run/run7';
const which = process.argv[3] || 'end';
const frames = JSON.parse(readFileSync(`${dir}/frames/frames.json`, 'utf8'));
const n = Number(process.env.N || 34);

const results = JSON.parse(readFileSync(`${dir}/results.json`, 'utf8')).results;
const won = results.filter((r) => r.done).length;
const card = which === 'end'
  ? {
      kicker: 'result',
      title: `${won} of ${results.length} jobs done`,
      lines: results.map((r) => `${r.done ? 'done  ' : 'failed'}   ${r.title}`),
      mono: true,
      footer: `DEEPSEEK V4.1 FLASH · ds41-r33-apex`,
    }
  : {
      kicker: 'needle in a haystack world',
      title: 'DeepSeek plays needle in a haystack',
      lines: [
        'A 7 kg sweeper robot in a messy six-room apartment. One arm, 0.5 kg payload, 0.34 m reach.',
        'The model sees four head cameras and nothing else: no map, no coordinates, no object list.',
        'It acts only through the robot\u2019s own controls: drive, turn, tilt the front camera, grab, release.',
        'Three jobs: fetch the mail, bring back an onion, find the sewing needle.',
      ],
      footer: 'DEEPSEEK V4.1 FLASH · ds41-r33-apex · three.js + Rapier',
    };

const { browser, page } = await openGame();
await page.evaluate(() => { window.__APP__.qa.setView('first'); window.__DIRECTOR__.cinema(true); });
await page.evaluate((c) => window.__DIRECTOR__.caption({ card: c }), card);
await new Promise((r) => setTimeout(r, 400));
const url = await page.evaluate(() => window.__DIRECTOR__.frame());
const buf = Buffer.from(url.split(',')[1], 'base64');
const tail = which === 'end' ? frames.slice(-n) : frames.slice(0, n);
for (const f of tail) writeFileSync(`${dir}/frames/${f.file}`, buf);
console.log('rewrote', tail.length, 'frames', tail[0].file, '..', tail[tail.length - 1].file, buf.length);
await browser.close();
