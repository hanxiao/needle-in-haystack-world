// Reach audit: for each grabbable object, the nearest legal stand pose that can take it.
import { openGame } from './lib.mjs';

const { browser, page } = await openGame();
const out = await page.evaluate(() => {
  const app = window.__APP__;
  const D = window.__DIRECTOR__;
  const robot = app.robot;
  const RAPIER = app.physics.RAPIER;
  const shape = new RAPIER.Cylinder(0.06, 0.19);
  const rot = { x: 0, y: 0, z: 0, w: 1 };
  const objs = D.objects().filter((o) => !o.static && o.mass <= 0.5);

  function free(x, z) {
    const hit = app.physics.world.intersectionWithShape(
      { x, y: 0.09, z }, rot, shape, undefined, undefined, undefined, robot.body,
      (collider) => {
        const o = app.physics.colliderToObj.get(collider.handle);
        if (!o) return false;
        if (o.isStatic && o.body.translation().y < 0.14) return false;
        return true;
      }
    );
    return !hit;
  }

  const rows = [];
  for (const o of objs) {
    const [ox, oy, oz] = o.pos;
    if (oy > 0.7) { rows.push({ name: o.name, y: oy, reach: null, why: 'high' }); continue; }
    let best = null;
    for (let r = 0.20; r <= 0.62; r += 0.04) {
      for (let i = 0; i < 32; i++) {
        const a = (i / 32) * Math.PI * 2;
        const x = ox + Math.cos(a) * r;
        const z = oz + Math.sin(a) * r;
        if (x < -5.3 || x > 5.3 || z < -3.5 || z > 3.5) continue;
        if (!free(x, z)) continue;
        robot.setPose([x, 0, z], Math.atan2(-(ox - x), -(oz - z)));
        app.physics.step();
        if (!robot.canReach({ x: ox, y: oy, z: oz })) continue;
        // line of sight from the head to the object
        const head = robot.getHeadPosition();
        const dx = ox - head.x, dy = oy - head.y, dz = oz - head.z;
        const d = Math.hypot(dx, dy, dz);
        const hit = app.physics.castRay(head, { x: dx / d, y: dy / d, z: dz / d }, d, robot);
        const clear = hit && hit.obj === app.physics.get(o.name);
        if (!clear) continue;
        best = { r: +r.toFixed(2), x: +x.toFixed(2), z: +z.toFixed(2), d: +d.toFixed(2), pitch: +(Math.asin(dy / d) * 180 / Math.PI).toFixed(0) };
        break;
      }
      if (best) break;
    }
    rows.push({ name: o.name, room: o.room, y: +oy.toFixed(2), reach: best });
  }
  return rows;
});
for (const r of out) {
  const s = r.reach ? `r=${r.reach.r} d=${r.reach.d} pitch=${r.reach.pitch}` : (r.why || 'unreachable');
  console.log(`${r.name.padEnd(18)} y=${String(r.y).padEnd(5)} ${String(r.room).padEnd(9)} ${s}`);
}
await browser.close();
