// Feasibility: for each candidate object, find a stand pose + tilt where the grab succeeds,
// and save the front view from there.
import { writeFileSync, mkdirSync } from 'node:fs';
import { openGame } from './lib.mjs';

const names = process.argv.slice(2);
const { browser, page } = await openGame();
mkdirSync('.run/feas', { recursive: true });

for (const name of names) {
  const out = await page.evaluate(({ name }) => {
    const app = window.__APP__;
    const d = window.__DIRECTOR__;
    const o = d.object(name);
    if (!o) return { name, err: 'missing' };
    const [ox, oy, oz] = o.pos;
    const robot = app.robot;
    const RAPIER = app.physics.RAPIER;
    const shape = new RAPIER.Cylinder(0.06, 0.19);
    const rot = { x: 0, y: 0, z: 0, w: 1 };
    const free = (x, z) => !app.physics.world.intersectionWithShape(
      { x, y: 0.09, z }, rot, shape, undefined, undefined, undefined, robot.body,
      (c) => {
        const ob = app.physics.colliderToObj.get(c.handle);
        if (!ob) return false;
        if (ob.isStatic && ob.body.translation().y < 0.14) return false;
        return true;
      }
    );
    const tried = [];
    for (const r of [0.3, 0.35, 0.4, 0.45, 0.5, 0.6]) {
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const x = ox + Math.cos(a) * r;
        const z = oz + Math.sin(a) * r;
        if (!free(x, z)) continue;
        const yaw = Math.atan2(-(ox - x), -(oz - z));
        robot.setPose([x, 0, z], yaw);
        app.physics.step();
        const head = robot.getHeadPosition();
        const dx = ox - head.x, dy = oy - head.y, dz = oz - head.z;
        const dist = Math.hypot(dx, dy, dz);
        const tilt = Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI;
        const hit = app.physics.castRay(head, { x: dx / dist, y: dy / dist, z: dz / dist }, dist, robot);
        const clear = hit && hit.obj === app.physics.get(name);
        tried.push({ r, a: +(a * 180 / Math.PI).toFixed(0), clear: !!clear, tilt: +tilt.toFixed(0) });
        if (!clear) continue;
        return { name, pos: o.pos, stand: [+x.toFixed(2), +z.toFixed(2)], yaw: +yaw.toFixed(2), tilt: +tilt.toFixed(0), dist: +dist.toFixed(2) };
      }
    }
    return { name, pos: o.pos, stand: null, tried: tried.length };
  }, { name });

  if (!out.stand) { console.log(JSON.stringify(out)); continue; }
  await page.evaluate(({ stand, yaw, tilt }) => {
    window.__DIRECTOR__.setPose([stand[0], 0, stand[1]], yaw);
    window.__APP__.qa.setView('first');
  }, out);
  await new Promise((r) => setTimeout(r, 300));
  await page.evaluate((t) => window.__PLAYER__.act({ type: 'tilt', deg: t }), out.tilt);
  await new Promise((r) => setTimeout(r, 200));
  const grab = await page.evaluate(() => window.__PLAYER__.act({ type: 'grab' }));
  const pose = await page.evaluate(() => window.__DIRECTOR__.pose());
  const views = await page.evaluate(() => window.__PLAYER__.observe());
  writeFileSync(`.run/feas/${name}-front.jpg`, Buffer.from(views.views.front.split(',')[1], 'base64'));
  console.log(JSON.stringify({ ...out, grab, held: pose.held }));
  await page.evaluate(() => { if (window.__APP__.robot.arm.held) window.__APP__.robot.release(); });
  await new Promise((r) => setTimeout(r, 200));
}
await browser.close();
