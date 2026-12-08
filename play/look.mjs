// Look at an object from a stand pose: four views + pose, for design decisions.
import { writeFileSync, mkdirSync } from 'node:fs';
import { openGame } from './lib.mjs';

const name = process.argv[2] || 'mail_1';
const tilt = Number(process.argv[3] ?? -50);
const { browser, page } = await openGame();
mkdirSync('.run/look', { recursive: true });
const info = await page.evaluate(({ name }) => window.__DIRECTOR__.object(name), { name });
console.log('object', JSON.stringify(info));
const views = await page.evaluate(({ name, tilt }) => {
  const d = window.__DIRECTOR__;
  const o = d.object(name);
  const [ox, oy, oz] = o.pos;
  const rooms = d.rooms();
  // stand 0.45 m away on the side of the room centre, face the object
  const room = rooms.find((r) => ox >= r.bounds.minX && ox <= r.bounds.maxX && oz >= r.bounds.minZ && oz <= r.bounds.maxZ);
  const cx = room ? (room.bounds.minX + room.bounds.maxX) / 2 : 0;
  const cz = room ? (room.bounds.minZ + room.bounds.maxZ) / 2 : 0;
  const dx = ox - cx, dz = oz - cz;
  const len = Math.hypot(dx, dz) || 1;
  const px = ox - (dx / len) * 0.45, pz = oz - (dz / len) * 0.45;
  const yaw = Math.atan2(-(ox - px), -(oz - pz));
  d.setPose([px, 0, pz], yaw);
  window.__APP__.qa.setView('first');
  return { px, pz, yaw, room: room && room.label };
}, { name, tilt });
await new Promise((r) => setTimeout(r, 500));
await page.evaluate((t) => window.__PLAYER__.act({ type: 'tilt', deg: t }), tilt);
const obs = await page.evaluate(() => window.__PLAYER__.observe());
for (const [k, v] of Object.entries(obs.views)) writeFileSync(`.run/look/${name}-${k}.jpg`, Buffer.from(v.split(',')[1], 'base64'));
console.log('pose', JSON.stringify(views), JSON.stringify(obs.state));
const grab = await page.evaluate(() => window.__PLAYER__.act({ type: 'grab' }));
console.log('grab', JSON.stringify(grab), JSON.stringify(await page.evaluate(() => window.__DIRECTOR__.pose())));
await browser.close();
