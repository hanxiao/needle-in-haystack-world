// Task pool, episode generator, per-episode odometer floor plan, and ground-truth judge.
import { createHash } from 'node:crypto';

const SPAWNS = [
  { x: -3.6, z: -1.2, yaw: -Math.PI / 2, room: 'living room' },
  { x: -4.6, z: -0.2, yaw: -Math.PI / 2, room: 'living room' },
  { x: -2.2, z: -2.9, yaw: 0, room: 'living room' },
  { x: -0.3, z: 1.5, yaw: Math.PI, room: 'hallway' },
  { x: 1.4, z: -0.1, yaw: -Math.PI / 2, room: 'kitchen' },
  { x: 3.6, z: 2.2, yaw: Math.PI, room: 'study' },
];

const TASKS = [
  {
    id: 'mail',
    title: 'Fetch the mail from the hallway',
    brief:
      'Two envelopes came through the front door and are lying on the hallway floor by the door. ' +
      'They are small white rectangles with a red stamp in the corner, about 20 g each; if the gripper ' +
      'reads much more, you have the wrong thing. Bring one into the living room and put it down ' +
      'there. The big loose sheets of paper lying around the living room are not the mail. ' +
      'The front door at the south end of the hallway is closed; do not drive into it.',
    match: /^mail_\d$/,
    dest: 'LIVING ROOM',
    rooms: ['living room', 'hallway', 'kitchen'],
  },
  {
    id: 'onion',
    title: 'Pick up the onion from the kitchen and bring it to the living room',
    brief:
      'A yellow onion rolled off the kitchen counter and is lying on the kitchen floor. It is a ' +
      'yellow-brown sphere about the size of a tennis ball, 150 g, and it is the only yellow thing ' +
      'on that floor: the white paper and the pale crumpled ball are not it. If the gripper reads ' +
      'much more or much less than 150 g, release it. Find it, pick it up, and carry it into the ' +
      'living room. Put it down there.',
    match: /^onion$/,
    dest: 'LIVING ROOM',
    rooms: ['kitchen', 'hallway', 'living room'],
  },
  {
    id: 'needle',
    title: 'Find the sewing needle',
    brief:
      'A sewing needle fell on the floor of the living room. It is 3 cm of bright steel, thin, easy to ' +
      'miss, and it weighs about 1 g (0.001 kg). Search the floor slowly and pick it up. If the gripper ' +
      'reports more than a few grams, you have the wrong thing.',
    match: /^needle$/,
    dest: null,
    rooms: ['living room', 'hallway'],
  },
];

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeEpisodes({ count = 3, seed = null, tasks = null } = {}) {
  const s = seed ?? (Date.now() & 0x7fffffff);
  const rand = rng(s);
  const pool = tasks ? TASKS.filter((t) => tasks.includes(t.id)) : [...TASKS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const episodes = [];
  for (let i = 0; i < count; i++) {
    const task = pool[i % pool.length];
    const spawns = SPAWNS.filter((sp) => task.rooms.includes(sp.room));
    const spawn = spawns[Math.floor(rand() * spawns.length)];
    episodes.push({
      index: i + 1,
      task,
      spawn,
      seed: createHash('sha256').update(`${s}:${i}:${task.id}`).digest('hex').slice(0, 12),
    });
  }
  return { seed: s, episodes };
}

export function layoutFor(spawn, rooms) {
  const fmt = (n) => (Math.round(n * 10) / 10).toFixed(1);
  const box = (r) => {
    const e0 = r.bounds.minX - spawn.x;
    const e1 = r.bounds.maxX - spawn.x;
    const n0 = -(r.bounds.maxZ - spawn.z);
    const n1 = -(r.bounds.minZ - spawn.z);
    return `east ${fmt(e0)}..${fmt(e1)}, north ${fmt(n0)}..${fmt(n1)}`;
  };
  const by = Object.fromEntries(rooms.map((r) => [r.id, r]));
  const opening = by.living && by.hallway
    ? `The living room reaches the hallway through one wide opening in its south wall, east ${fmt(-0.9 - spawn.x)}..${fmt(0.15 - spawn.x)} at north ${fmt(-(0.7 - spawn.z))}. `
    : '';
  return (
    'FLOOR PLAN in your odometer frame, in metres, east and north from your start at 0,0. ' +
    `living room: ${box(by.living)}. ` +
    `kitchen and dining: ${box(by.kitchen)}, open to the living room along its south side. ` +
    `hallway: ${box(by.hallway)}, the front door is at its far (south) end. ` +
    `bedroom: ${box(by.bedroom)}. ` +
    `bathroom: ${box(by.bathroom)}. ` +
    `study: ${box(by.study)}. ` +
    opening +
    'There are no doors to open.'
  );
}

export function judge(task, objects, pose, everHeld, rooms) {
  const picked = everHeld.some((n) => task.match.test(n));
  if (!task.dest) return { ok: picked, reason: picked ? 'in the gripper' : 'never picked it up' };
  if (!picked) return { ok: false, reason: 'never picked up the target' };
  if (pose.held) return { ok: false, reason: 'still holding it' };
  const roomOf = (p) => {
    const r = rooms.find((rr) => p[0] >= rr.bounds.minX && p[0] <= rr.bounds.maxX && p[2] >= rr.bounds.minZ && p[2] <= rr.bounds.maxZ);
    return r ? r.label : null;
  };
  const targets = objects.filter((o) => task.match.test(o.name));
  const where = targets.map((o) => roomOf(o.pos));
  const ok = where.includes(task.dest);
  return { ok, reason: ok ? `left it in the ${task.dest.toLowerCase()}` : `left it in ${where.filter(Boolean).join(' / ') || 'no room'}` };
}

export { TASKS, SPAWNS };
