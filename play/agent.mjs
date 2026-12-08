// DeepSeek plays needle-in-haystack-world.
//
// The model sees only the robot's four head cameras, its heading, its dead-reckoned
// odometer and a gripper mass sensor. It acts only through the robot's own controls.
// It never receives a world position, an object list, or the minimap. The director
// (recording) sees everything; the model does not.
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { openGame } from './lib.mjs';

const KEY = process.env.DEEPSEEK_KEY || 'sk-ds41-eb335356816bae67a924b2d88efe3429701bd6fcd4844824f72c52f17aea094d';
const BASE = process.env.DEEPSEEK_BASE || 'https://34-128-105-175.sslip.io';
const MODEL = process.env.DEEPSEEK_MODEL || 'ds41-r33-apex';

const RUN = process.env.RUN_DIR || '.run/live';
const FPS = Number(process.env.CAP_FPS || 24);
const MAX_STEPS = Number(process.env.MAX_STEPS || 34);
const TASK_FILTER = process.env.TASK ? process.env.TASK.split(',').map(Number) : null;

// ---------------------------------------------------------------- tasks

const LAYOUT =
  'FLOOR PLAN in your odometer frame, in metres, east and north from your start at 0,0. ' +
  'living room: east -1.9..3.7, north -1.8..2.5. ' +
  'kitchen and dining: east 3.9..9.1, north -1.8..2.5, open to the living room along its south side. ' +
  'hallway: east 2.3..4.1, north -4.9..-2.0, the front door is at its far (south) end. ' +
  'bedroom: east -1.9..2.1, north -4.9..-2.0. ' +
  'bathroom: east 4.3..6.3, north -4.9..-2.0. ' +
  'study: east 6.5..9.1, north -4.9..-2.0. ' +
  'The living room reaches the hallway through one wide opening in its south wall, east 2.7..3.7 at north -1.9. ' +
  'There are no doors to open.';

const COMPASS_NOTE =
  'Heading is a compass bearing: 0 north, 90 east, 180 south, 270 west. Turning left decreases it. ' +
  'Your odometer starts at 0 m east, 0 m north, at the spot in the living room where you began.';

export const TASKS = [
  {
    id: 'mail',
    title: 'Fetch the mail from the hallway',
    brief: 'Two envelopes came through the front door and are lying on the hallway floor by the door. They are small white rectangles with a red stamp in the corner, about 20 g each; if the gripper reads much more, you have the wrong thing. Bring one back to where you started and put it down there. Release it as soon as your odometer reads within 1 m of 0,0. The big loose sheets of paper lying around the living room are not the mail. The front door at the south end of the hallway is open; do not drive out of it.',
    match: /^mail_\d$/,
    carry: 1.5,
  },
  {
    id: 'onion',
    title: 'Bring the onion back to the living room',
    brief: 'A yellow onion rolled off the kitchen counter and is lying on the kitchen floor. It weighs about 150 g; if the gripper reads much more or much less, you have the wrong thing and should release it. Find it, pick it up, and carry it back to where you started. Release it as soon as your odometer reads within 1 m of 0,0.',
    match: /^onion$/,
    carry: 2.0,
  },
  {
    id: 'needle',
    title: 'Find the sewing needle',
    brief: 'A sewing needle fell on the floor of the living room. It is 3 cm of bright steel, thin, easy to miss, and it weighs about 1 g (0.001 kg). Search the floor slowly and pick it up. If the gripper reports more than a few grams, you have the wrong thing.',
    match: /^needle$/,
    carry: 0,
  },
];

// ---------------------------------------------------------------- model

function systemPrompt(task) {
  return `You are the onboard brain of a small sweeper robot in a messy apartment.

Your body: 7 kg, 0.35 m wide, 0.4 m/s (0.55 with boost), a 3-DOF arm with a 0.5 kg payload and 0.34 m reach, mounted low. You can lift light things off the floor or a low surface. You cannot reach tables, counters or shelves, and you cannot climb or jump.

Your senses: four fixed head cameras at 0.30 m height, 120 degrees each, front / right / left / back. They are your only eyes. You have no map, no coordinates, no object list and no view from above. You know your heading from a compass and how far you have driven from wheel odometry. Everything else is what you remember in your notes.

Your controls, one per turn, as JSON:
{"think":"one short sentence","notes":"your updated memory, max 60 words","action":{"type":"drive","meters":1.5,"boost":false}}
{"think":"...","action":{"type":"back","meters":0.5}}
{"think":"...","action":{"type":"face","bearing":180}}
{"think":"...","action":{"type":"turn","deg":-20}}
{"think":"...","action":{"type":"tilt","deg":-45}}
{"think":"...","action":{"type":"grab"}}
{"think":"...","action":{"type":"release"}}
{"think":"...","action":{"type":"wait","sec":1}}

Rules:
- face: rotate in place to an absolute compass bearing, shortest way, at 120 deg/s. Use this before every drive: work out the bearing from your odometer and the floor plan, face it, then drive. Do not chain turns.
- turn: degrees, positive is left (counter-clockwise), negative is right, max 180 per command. For small corrections only.
- tilt: aims your FRONT camera up or down, in degrees from level: 0 level, -60 straight down at your feet, +15 up. The other three cameras stay level. Default is -20.
- drive: straight ahead on your current heading, 0.05 to 6 m. It returns the metres actually covered and blocked=true if something stopped you.
- back: reverse, same units.
- grab: the arm reaches along your FRONT camera axis, within 0.8 m and inside the 0.5 kg payload, and takes the nearest thing it can lift. Returns mass_kg, or "nothing_in_reach" plus nearest_m, the distance to the closest liftable thing on that axis. If nearest_m is above 0.35, drive that much closer minus 0.3 m and grab again; do not creep in 10 cm steps.
- release: opens the gripper; the object drops at your feet.
- Plan with the floor plan: pick the next waypoint, face its bearing, drive the distance, then look again. Recompute after every move; do not trust a stale plan.
- If a drive is blocked, back up 0.4-0.6 m before turning: turning in place against furniture just grinds.
- Two blocked drives in the same spot mean the route is wrong, not the distance.
- You cannot see a held object in your cameras. The gripper tells you its mass.
- Before you grab, tilt down and look at the object in the FRONT view to be sure it is the right one.

${LAYOUT}

${COMPASS_NOTE}

TASK: ${task.brief}`;
}

async function callModel(views, prompt, history, state, notes) {
  const content = [
    { type: 'text', text: `Your four camera views, in this order: FRONT, RIGHT, LEFT, BACK.\n\n${prompt}` },
  ];
  for (const k of ['front', 'right', 'left', 'back']) {
    content.push({ type: 'text', text: k.toUpperCase() });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: views[k].split(',')[1] } });
  }
  if (history.length) {
    content.push({ type: 'text', text: 'Your recent actions:\n' + history.slice(-6).join('\n') });
  }
  content.push({
    type: 'text',
    text: `${state}\nYour notes: ${notes || '(empty)'}\n\nWhat is your next action? Answer with one JSON object.`,
  });
  const body = {
    model: MODEL,
    max_tokens: 500,
    system: 'You are a robot controller. Reply with one JSON object only, no prose, no code fence.',
    messages: [{ role: 'user', content }],
    thinking: { type: 'disabled' },
  };
  const t = Date.now();
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = (json.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
  return { text, ms: Date.now() - t, usage: json.usage };
}

function parseAction(text) {
  let s = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < 0) return null;
  s = s.slice(start, end + 1);
  try {
    const o = JSON.parse(s);
    if (!o.action || !o.action.type) return null;
    return o;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- recorder

class Recorder {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.n = 0;
    this.t0 = Date.now();
    this.list = [];
    this.busy = false;
    this.lastAt = 0;
  }

  async grab(page, minGapMs = 0) {
    if (this.busy) return;
    const now = Date.now();
    if (now - this.lastAt < minGapMs) return;
    this.busy = true;
    this.lastAt = now;
    try {
      const url = await page.evaluate(() => window.__DIRECTOR__.frame());
      const file = `f${String(this.n++).padStart(5, '0')}.jpg`;
      writeFileSync(`${this.dir}/${file}`, Buffer.from(url.split(',')[1], 'base64'));
      this.list.push({ file, t: (now - this.t0) / 1000 });
    } catch {
      /* page busy or closing */
    } finally {
      this.busy = false;
    }
  }

  // Hold a still frame on screen for `ms` of video time.
  hold(ms) {
    const last = this.list[this.list.length - 1];
    if (last) last.hold = (last.hold || 0) + ms / 1000;
  }

  write() {
    writeFileSync(`${this.dir}/frames.json`, JSON.stringify(this.list));
  }
}

async function captureWhile(page, rec, promise, fps = FPS) {
  const gap = Math.max(12, Math.round(1000 / fps));
  let done = false;
  const p = promise.then((v) => { done = true; return v; });
  while (!done) {
    await rec.grab(page, gap);
    await new Promise((r) => setTimeout(r, Math.max(4, gap - 18)));
  }
  return p;
}

// ---------------------------------------------------------------- run

function actionLabel(a) {
  if (!a) return '—';
  switch (a.type) {
    case 'drive': return `DRIVE ${(+a.meters || 0).toFixed(2)} m${a.boost ? ' · BOOST' : ''}`;
    case 'back': return `REVERSE ${(+a.meters || 0).toFixed(2)} m`;
    case 'turn': return `TURN ${Number(a.deg) > 0 ? 'LEFT' : 'RIGHT'} ${Math.abs(Number(a.deg) || 0)}°`;
    case 'face': return `FACE ${Math.round(Number(a.bearing) || 0)}°`;
    case 'tilt': return `TILT CAMERA ${Number(a.deg) > 0 ? 'UP' : 'DOWN'} ${Math.abs(Number(a.deg) || 0)}°`;
    case 'grab': return 'GRAB';
    case 'release': return 'RELEASE';
    case 'wait': return `WAIT ${a.sec || 1} s`;
    default: return String(a.type).toUpperCase();
  }
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compass(yaw) {
  const bearing = ((360 - (yaw * 180) / Math.PI) % 360 + 360) % 360;
  return `${Math.round(bearing)}° ${COMPASS[Math.round(bearing / 45) % 8]}`;
}

async function main() {
  mkdirSync(RUN, { recursive: true });
  const log = (o) => {
    appendFileSync(`${RUN}/log.jsonl`, JSON.stringify(o) + '\n');
    const { views, ...rest } = o;
    console.log(JSON.stringify(rest));
  };

  const { browser, page, logs } = await openGame();
  const rec = new Recorder(`${RUN}/frames`);

  await page.evaluate(() => {
    window.__APP__.qa.setView('first');
    window.__DIRECTOR__.look(-0.22);
    window.__DIRECTOR__.cinema(true);
  });
  await new Promise((r) => setTimeout(r, 600));

  // title card
  await page.evaluate((c) => window.__DIRECTOR__.caption({ card: c }), {
    kicker: 'needle in a haystack world',
    title: 'DeepSeek plays needle in a haystack',
    lines: [
      'A 7 kg sweeper robot in a messy six-room apartment. One arm, 0.5 kg payload, 0.34 m reach.',
      'The model sees four head cameras and nothing else: no map, no coordinates, no object list.',
      'It acts only through the robot\u2019s own controls: drive, turn, tilt the front camera, grab, release.',
      'Three jobs: fetch the mail, bring back an onion, find the sewing needle.',
    ],
    footer: `DEEPSEEK V4.1 FLASH · ${MODEL} · three.js + Rapier`,
  });
  for (let i = 0; i < 34; i++) { await rec.grab(page, 0); rec.hold(120); await new Promise((r) => setTimeout(r, 60)); }
  await page.evaluate(() => window.__DIRECTOR__.caption({ card: null }));

  const tasks = TASK_FILTER ? TASK_FILTER.map((i) => TASKS[i - 1]) : TASKS;
  const results = [];
  let step = 0;
  // Dead reckoning origin: the odometer only ever reports distance travelled, never a world frame.
  const origin = await page.evaluate(() => window.__DIRECTOR__.pose());

  for (let ti = 0; ti < tasks.length; ti++) {
    const task = tasks[ti];
    let notes = '';
    const history = [];
    let done = false;
    let everHeld = [];
    let released = false;

    // Each job is its own episode: robot back at the start, clutter back where it was.
    if (ti > 0) {
      await page.evaluate(() => window.__DIRECTOR__.reset());
      await new Promise((r) => setTimeout(r, 900));
    }

    await page.evaluate((c) => window.__DIRECTOR__.caption(c), {
      kicker: `TASK ${ti + 1} / ${tasks.length}`,
      task: task.title.toUpperCase(),
      status: 'MODEL SEES ONLY THE FOUR CAMERAS',
      action: 'READY',
      note: task.brief,
      model: `DEEPSEEK V4.1 FLASH · ${MODEL}`,
    });
    for (let i = 0; i < 10; i++) {
      await rec.grab(page, 0);
      rec.hold(130);
      await new Promise((r) => setTimeout(r, 90));
    }

    for (let k = 0; k < MAX_STEPS && !done; k++) {
      step++;
      const obs = await page.evaluate(() => window.__PLAYER__.observe());
      const pose0 = await page.evaluate(() => window.__DIRECTOR__.pose());
      const stateBlock =
        `STATE: heading ${compass(pose0.yaw)} · front camera ${obs.state.front_camera_tilt_deg}° · ` +
        `odometer since start: ${(pose0.pos[0] - origin.pos[0]).toFixed(1)} m east, ${(-(pose0.pos[2] - origin.pos[2])).toFixed(1)} m north · ` +
        `gripper: ${obs.state.gripper.holding ? `${obs.state.gripper.mass_kg} kg held` : 'empty'} · ` +
        `last: ${history.length ? history[history.length - 1] : 'none yet'}`;

      const prompt = systemPrompt(task);
      let decision = null;
      let raw = '';
      for (let attempt = 0; attempt < 2 && !decision; attempt++) {
        try {
          const r = await callModel(obs.views, prompt + (attempt ? '\n\nReturn one JSON object only.' : ''), history, stateBlock, notes);
          raw = r.text;
          decision = parseAction(r.text);
          log({ step, task: task.id, phase: 'decide', ms: r.ms, text: r.text, usage: r.usage, attempt });
        } catch (e) {
          log({ step, task: task.id, phase: 'error', error: String(e.message || e) });
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!decision) { log({ step, task: task.id, phase: 'giveup', raw }); break; }
      if (decision.notes) notes = String(decision.notes).slice(0, 400);

      const a = decision.action;
      if (a.type === 'drive') a.meters = Math.max(0.05, Math.min(6, Number(a.meters) || 0.5));
      if (a.type === 'back') a.meters = Math.max(0.05, Math.min(3, Number(a.meters) || 0.4));
      if (a.type === 'turn') a.deg = Math.max(-180, Math.min(180, Number(a.deg) || 0));
      if (a.type === 'tilt') a.deg = Math.max(-60, Math.min(15, Number(a.deg) || 0));

      await page.evaluate((c) => window.__DIRECTOR__.caption(c), {
        kicker: `TASK ${ti + 1} / ${tasks.length} · STEP ${k + 1}`,
        task: task.title.toUpperCase(),
        status: `HEADING ${compass(pose0.yaw)} · ${obs.state.gripper.holding ? `${obs.state.gripper.mass_kg} kg HELD` : 'GRIPPER EMPTY'}`,
        action: actionLabel(a),
        note: decision.think || '',
        model: `DEEPSEEK V4.1 FLASH · ${MODEL}`,
      });

      await rec.grab(page, 0);
      rec.hold(430);
      await new Promise((r) => setTimeout(r, 40));

      const t0 = Date.now();
      const actPromise = page.evaluate((cmd) => window.__PLAYER__.act(cmd), a);
      const result = await captureWhile(page, rec, actPromise, FPS);
      const ms = Date.now() - t0;
      await rec.grab(page, 0);
      rec.hold(240);

      const line = `${actionLabel(a)} -> ${JSON.stringify(result)}`;
      history.push(line);
      log({ step, task: task.id, phase: 'act', action: a, result, ms, think: decision.think, notes });
      console.log(`  ${line}`);

      const objs = await page.evaluate(() => window.__DIRECTOR__.objects());
      const pose = await page.evaluate(() => window.__DIRECTOR__.pose());
      if (pose.held && !everHeld.includes(pose.held)) everHeld.push(pose.held);
      if (!pose.held && everHeld.length && !released) released = true;

      const targets = objs.filter((o) => task.match.test(o.name));
      const picked = everHeld.some((n) => task.match.test(n));
      const home = targets.length
        ? Math.min(...targets.map((o) => Math.hypot(o.pos[0] - origin.pos[0], o.pos[2] - origin.pos[2])))
        : Infinity;
      const ok = task.carry === 0
        ? picked
        : picked && !pose.held && home <= 2.5;

      if (ok) {
        done = true;
        await page.evaluate((c) => window.__DIRECTOR__.caption(c), {
          kicker: `TASK ${ti + 1} / ${tasks.length} · DONE`,
          status: `SUCCESS · ${picked ? everHeld.filter((n) => task.match.test(n))[0] : ''}`.toUpperCase(),
          action: 'COMPLETE',
          note: decision.think || '',
        });
        for (let i = 0; i < 12; i++) { await rec.grab(page, 0); rec.hold(150); await new Promise((r) => setTimeout(r, 80)); }
      }
    }

    results.push({ task: task.id, title: task.title, done, steps: step });
    log({ task: task.id, phase: 'end', done, notes, everHeld, pose: await page.evaluate(() => window.__DIRECTOR__.pose()) });
    if (!done) {
      await page.evaluate((c) => window.__DIRECTOR__.caption(c), {
        kicker: `TASK ${ti + 1} / ${tasks.length} · OUT OF STEPS`,
        status: 'FAILED',
        action: 'END',
        note: '',
      });
      for (let i = 0; i < 8; i++) { await rec.grab(page, 0); rec.hold(120); await new Promise((r) => setTimeout(r, 70)); }
    }
  }

  rec.write();
  writeFileSync(`${RUN}/results.json`, JSON.stringify({ model: MODEL, results, browserLogs: logs.slice(0, 10) }, null, 1));
  console.log('results', JSON.stringify(results));

  // end card
  const won = results.filter((r) => r.done).length;
  await page.evaluate((c) => window.__DIRECTOR__.caption({ card: c }), {
    kicker: 'result',
    title: `${won} of ${results.length} jobs done`,
    lines: results.map((r) => `${r.done ? 'done ' : 'failed  '}  ${r.title}`),
    footer: `DEEPSEEK V4.1 FLASH · ${MODEL}`,
  });
  for (let i = 0; i < 34; i++) { await rec.grab(page, 0); rec.hold(130); await new Promise((r) => setTimeout(r, 60)); }
  rec.write();
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
