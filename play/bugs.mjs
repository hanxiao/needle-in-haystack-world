// Play-time bug report: facts only, one page load.
import { openGame } from './lib.mjs';

const { browser, page } = await openGame();
const ev = (fn, arg) => page.evaluate(fn, arg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. first person: does A/D rotate or strafe?
await ev(() => { window.__APP__.qa.setView('first'); window.__APP__.qa.teleport(-3.6, -1.2, 0); });
await sleep(400);
const before = await ev(() => ({ ...window.__DIRECTOR__.pose() }));
await ev(() => window.__APP__.qa.press('KeyA', 1200));
await sleep(1500);
const afterA = await ev(() => ({ ...window.__DIRECTOR__.pose() }));
await ev(() => window.__APP__.qa.press('KeyW', 800));
await sleep(1100);
const afterW = await ev(() => ({ ...window.__DIRECTOR__.pose() }));
console.log('FP A 1.2s:', JSON.stringify({ yaw0: before.yaw, yaw1: afterA.yaw, moved: Math.hypot(afterA.pos[0] - before.pos[0], afterA.pos[2] - before.pos[2]).toFixed(2) }));
console.log('FP W 0.8s:', JSON.stringify({ moved: Math.hypot(afterW.pos[0] - afterA.pos[0], afterW.pos[2] - afterA.pos[2]).toFixed(2) }));

// 2. spawn facing: is the first metre blocked?
await ev(() => { window.__APP__.qa.reset(); window.__APP__.qa.setView('first'); });
await sleep(600);
const spawn = await ev(() => window.__DIRECTOR__.pose());
const drive = await ev(() => window.__PLAYER__.act({ type: 'drive', meters: 1.0 }));
console.log('spawn', JSON.stringify(spawn.pos), 'yaw', spawn.yaw, '-> drive 1.0:', JSON.stringify(drive));

// 3. can the robot leave through the front door?
await ev(() => window.__DIRECTOR__.setPose([-0.3, 0, 2.0], Math.PI)); // hallway, facing south
await sleep(400);
const out = await ev(() => window.__PLAYER__.act({ type: 'drive', meters: 3.0 }));
const outside = await ev(() => window.__DIRECTOR__.pose());
console.log('front door drive:', JSON.stringify(out), '->', JSON.stringify(outside));

// 4. does object.room follow the object?
await ev(() => window.__APP__.qa.reset());
await sleep(500);
const rooms = await ev(() => {
  const a = window.__APP__;
  const before = a.qa.object('mail_1').room;
  a.qa.teleportNear('mail_1', 0.35);
  a.qa.grabByName('mail_1');
  const p = a.robot.group.position;
  a.robot.setPose([-3.0, 0, -1.0], 0);
  a.robot.release();
  return { before, afterCarry: a.qa.object('mail_1').room, pos: a.qa.object('mail_1').pos.map((v) => +v.toFixed(2)) };
});
console.log('mail room field:', JSON.stringify(rooms));

// 5. can the front camera see the floor at grab range? (no tilt API)
const cam = await ev(() => {
  const a = window.__APP__;
  a.qa.reset();
  return { tiltApi: typeof a.qa.tilt, frontPitch: a.robot.cameras.front.rotation.x };
});
console.log('camera tilt api:', JSON.stringify(cam));

await browser.close();
