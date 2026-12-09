// Self-contained episode loop: observe, query model endpoint, act, record live HTML HUD, judge.
import { Recorder, render } from './record.mjs';
import { judge, layoutFor } from './tasks.mjs';
import { parseAction } from './model.mjs';

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compass = (yaw) => {
  const bearing = ((360 - (yaw * 180) / Math.PI) % 360 + 360) % 360;
  return `${Math.round(bearing)}° ${COMPASS[Math.round(bearing / 45) % 8]}`;
};

const SYSTEM =
  'You are a robot controller. Reply with one JSON object only, no prose, no code fence.';

function rules(task, layout) {
  return `You are the onboard brain of a small sweeper robot in a messy apartment.

Your body: 7 kg rubber-wheeled base (45 N traction), 0.35 m wide, 0.4 m/s (0.55 m/s with boost), and a 3-DOF arm with a 0.5 kg payload and 0.34 m reach mounted low. You can lift light objects off the floor or low surfaces, move clutter out of your way with grab/release, and push lighter movable obstacles (chairs, boxes, bins, baskets) aside by driving into them (boost: true pushes harder). Heavy furniture (tables, sofas, cabinets, beds, walls) will not move, and you cannot climb, jump, or reach counters and shelves.

Your senses: four fixed head cameras at 0.30 m height, 120 degrees each, front / right / left / back. They are your only eyes. You have no map of what is where, no coordinates, no object list and no view from above. You know your heading from a compass and how far you have driven from wheel odometry. Everything else is what you remember in your notes.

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
- face: rotate in place to an absolute compass bearing, shortest way, at 120 deg/s. Work out the bearing from your odometer and the floor plan, face it, then drive. Do not chain turns.
- turn: degrees, positive is left, negative is right, max 180. For small corrections only.
- tilt: aims your FRONT camera up or down, in degrees from level: 0 level, -60 straight down at your feet, +15 up. The other three cameras stay level. Default is -20.
- drive: straight ahead on your current heading, 0.05 to 6 m. Set boost: true to move faster or push lighter obstacles (chairs, boxes, bins) out of the way. Returns the metres actually covered and blocked=true if an immovable obstacle stopped you.
- back: reverse, same units.
- grab: the arm reaches along your FRONT camera axis (0.34 m reach, 0.5 kg payload) and picks up the nearest liftable object, whether it is your target or light clutter blocking your way or covering something underneath. Returns mass_kg on success, or on failure nearest_m (horizontal distance from your centre to the nearest liftable surface along that axis).
- release: opens the gripper; the held object drops at your feet.
- Plan with the floor plan and your camera views; recompute after each move.
- If a drive is blocked by immovable furniture, back up 0.4-0.6 m before turning or choose a clearer path; if blocked by a light obstacle like a chair or box, you can push it aside with boost: true or go around it.
- You cannot see a held object in your cameras. The gripper tells you its mass.

${layout}

Heading is a compass bearing: 0 north, 90 east, 180 south, 270 west. Turning left decreases it. Your odometer starts at 0 m east, 0 m north, at the spot where you began.

TASK: ${task.brief}`;
}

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

const ARM_ACTIONS = new Set(['grab', 'release']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function playEpisode(world, model, episode, opts = {}) {
  const { rec, maxSteps = 40, onLog = () => {}, taskIndex = 1, taskTotal = 1 } = opts;
  const origin = episode.spawn;
  let notes = '';
  const history = [];
  let everHeld = [];
  let done = false;
  let steps = 0;

  await world.reset({ x: origin.x, z: origin.z, yaw: origin.yaw, tilt: -0.35 });
  await world.clearThinking();
  await sleep(700);
  const rooms = await world.rooms();
  const layout = layoutFor(origin, rooms);

  await world.caption({
    kicker: taskTotal > 1 ? `TASK ${taskIndex} / ${taskTotal}` : 'DEMO',
    task: episode.task.title,
    brief: episode.task.brief,
    action: 'READY',
    note: '',
    model: opts.modelLabel || '',
  });
  await world.nextFrame();
  await rec.wait(world, 900);

  for (let k = 0; k < maxSteps && !done; k++) {
    steps++;
    const obs = await world.observation();
    const pose = await world.pose();
    const state =
      `STATE: heading ${compass(pose.yaw)} · front camera ${obs.state.front_camera_tilt_deg}° · ` +
      `odometer since start: ${(pose.pos[0] - origin.x).toFixed(1)} m east, ${(-(pose.pos[2] - origin.z)).toFixed(1)} m north · ` +
      `gripper: ${obs.state.gripper.holding ? `${obs.state.gripper.mass_kg} kg held` : 'empty'} · ` +
      `last: ${history.length ? history[history.length - 1] : 'none yet'}`;

    const images = ['front', 'right', 'left', 'back'].map((k2) => ({ label: k2.toUpperCase(), data: obs.views[k2].split(',')[1] }));
    let decision = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2 && !decision; attempt++) {
      try {
        const reply = await model.call({
          system: SYSTEM,
          images,
          text: `Your four camera views, in this order: FRONT, RIGHT, LEFT, BACK.\n\n${rules(episode.task, layout)}`,
          extraText:
            (history.length ? `Your recent actions:\n${history.slice(-6).join('\n')}\n\n` : '') +
            `${state}\nYour notes: ${notes || '(empty)'}\n\nWhat is your next action? Answer with one JSON object.` +
            (attempt ? '\nReturn one JSON object only.' : ''),
        });
        decision = parseAction(reply.text);
        if (!decision) lastErr = reply.text;
        if (reply.thinking) await world.thinking(steps, reply.thinking);
        onLog({ episode: episode.index, step: steps, phase: 'decide', ms: reply.ms, text: reply.text, thinking: reply.thinking || '', usage: reply.usage });
      } catch (e) {
        lastErr = String(e.message || e);
        onLog({ episode: episode.index, step: steps, phase: 'error', error: lastErr });
        await sleep(1200);
      }
    }
    if (!decision) {
      onLog({ episode: episode.index, step: steps, phase: 'giveup', raw: lastErr });
      break;
    }
    if (decision.notes) notes = String(decision.notes).slice(0, 400);

    const a = decision.action;
    if (a.type === 'drive') a.meters = Math.max(0.05, Math.min(6, Number(a.meters) || 0.5));
    if (a.type === 'back') a.meters = Math.max(0.05, Math.min(3, Number(a.meters) || 0.4));
    if (a.type === 'turn') a.deg = Math.max(-180, Math.min(180, Number(a.deg) || 0));
    if (a.type === 'tilt') a.deg = Math.max(-60, Math.min(15, Number(a.deg) || 0));
    if (a.type === 'face') a.bearing = ((Number(a.bearing) || 0) % 360 + 360) % 360;

    await world.caption({
      kicker: taskTotal > 1 ? `TASK ${taskIndex} / ${taskTotal} · STEP ${k + 1}` : `STEP ${k + 1}`,
      task: episode.task.title,
      action: actionLabel(a),
      note: decision.think || '',
      model: opts.modelLabel || '',
    });

    await world.nextFrame();
    const armWork = ARM_ACTIONS.has(a.type);
    await rec.wait(world, armWork ? 550 : 420);

    const t0 = Date.now();
    const result = await rec.during(world, world.act(a));
    const ms = Date.now() - t0;

    await rec.wait(world, armWork ? 420 : 220);

    history.push(`${actionLabel(a)} -> ${JSON.stringify(result)}`);
    onLog({ episode: episode.index, step: steps, phase: 'act', action: a, result, ms, think: decision.think, notes });

    const pose2 = await world.pose();
    if (pose2.held && !everHeld.includes(pose2.held)) everHeld.push(pose2.held);
    const objects = await world.objects();
    const verdict = judge(episode.task, objects, pose2, everHeld, rooms);

    if (verdict.ok) {
      done = true;
      await world.caption({
        kicker: taskTotal > 1 ? `TASK ${taskIndex} / ${taskTotal} · DONE` : 'DONE',
        action: 'COMPLETE',
        note: verdict.reason,
      });
      await world.nextFrame();
      await rec.wait(world, 1200);
    }
  }

  if (!done) {
    await world.caption({
      kicker: taskTotal > 1 ? `TASK ${taskIndex} / ${taskTotal} · OUT OF STEPS` : 'OUT OF STEPS',
      action: 'END',
      note: '',
    });
    await world.nextFrame();
    await rec.wait(world, 800);
  }

  return { task: episode.task.id, title: episode.task.title, done, steps, notes, everHeld };
}

export async function playRun(world, model, { episodes, seed, out, dir, maxSteps = 40, fps = 30, onLog = () => {}, modelLabel = '' }) {
  const rec = new Recorder(dir, fps);
  const results = [];

  await world.caption({
    card: {
      kicker: 'needle in a haystack world',
      title: episodes.length === 1 ? episodes[0].task.title : 'An agent plays needle in a haystack',
      lines: [
        'A 7 kg sweeper robot in a messy six-room apartment. One arm, 0.5 kg payload, 0.34 m reach.',
        'The model sees only four head cameras and a compass: no object map, no coordinates, no object list.',
        episodes.length === 1 ? `Seed ${seed}.` : `${episodes.length} jobs, seed ${seed}.`,
      ],
      footer: modelLabel,
    },
  });
  await world.nextFrame();
  await rec.grab(world, 0);
  rec.hold(1600);
  await world.caption({ card: null });
  await world.nextFrame();

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    const r = await playEpisode(world, model, ep, {
      rec, maxSteps, fps, onLog, taskIndex: i + 1, taskTotal: episodes.length, modelLabel,
    });
    results.push({ ...r, spawn: ep.spawn, seed: ep.seed });
    onLog({ episode: ep.index, phase: 'end', ...r, pose: await world.pose() });
  }

  await rec.stop(world);
  const won = results.filter((r) => r.done).length;
  await world.caption({
    card: {
      kicker: 'result',
      title: results.length === 1
        ? (results[0].done ? 'Delivered' : 'Not delivered')
        : `${won} of ${results.length} jobs done`,
      lines: results.map((r) => `${r.done ? 'done  ' : 'failed'}   ${r.title} (${r.steps} steps)`),
      mono: true,
      footer: modelLabel,
    },
  });
  await world.nextFrame();
  await rec.grab(world, 0);
  rec.hold(3000);
  rec.save();

  if (out) render(dir, out, 30);
  return { model: modelLabel, seed, results };
}
