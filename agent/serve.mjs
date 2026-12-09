// Robot-honest HTTP API for any external agent (Claude Code, Codex, pi, custom scripts).
//
//   GET  /help                 -> agents.md skill guide
//   GET  /health               -> { ok, ready }
//   GET  /task                 -> { id, title, brief, floor_plan }
//   GET  /observation          -> { views: {front,right,left,back}, state }
//   GET  /camera/:side.jpg     -> raw JPEG bytes for front|right|left|back
//   POST /action[?observe=1]   -> executes one robot control command
//   POST /reset                -> resets episode (optional {"task":"onion","seed":2})
//   GET  /status               -> { done, reason, steps }
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, layoutFor, makeEpisodes, TASKS } from './tasks.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENTS_MD = join(HERE, '..', 'agents.md');

export async function serveAgentApi(world, { port = 8099, episode = null } = {}) {
  let current = episode;
  let rooms = await world.rooms();
  let steps = 0;
  let everHeld = [];

  if (current) {
    await world.reset({ x: current.spawn.x, z: current.spawn.z, yaw: current.spawn.yaw, tilt: -0.35 });
    await world.caption({ kicker: 'AGENT', task: current.task.title, action: 'READY', note: '', model: '' });
  }

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let s = '';
      req.on('data', (d) => { s += d; if (s.length > 1e6) req.destroy(); });
      req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
      req.on('error', reject);
    });

  async function buildObservation() {
    const obs = await world.observation();
    const pose = await world.pose();
    const o = current ? current.spawn : { x: 0, z: 0 };
    return {
      views: obs.views,
      state: {
        ...obs.state,
        odometer: {
          east: +(pose.pos[0] - o.x).toFixed(2),
          north: +(-(pose.pos[2] - o.z)).toFixed(2),
        },
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/help') {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
        res.end(readFileSync(AGENTS_MD, 'utf8'));
        return;
      }
      if (url.pathname === '/health') return send(200, { ok: true, ready: true });
      if (url.pathname === '/task') {
        if (!current) return send(404, { error: 'no episode' });
        return send(200, {
          id: current.task.id,
          title: current.task.title,
          brief: current.task.brief,
          floor_plan: layoutFor(current.spawn, rooms),
        });
      }
      if (url.pathname === '/observation') {
        return send(200, await buildObservation());
      }
      const camMatch = url.pathname.match(/^\/camera\/(front|right|left|back)\.jpg$/);
      if (camMatch) {
        const obs = await world.observation();
        const b64 = obs.views[camMatch[1]].split(',')[1];
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        res.end(Buffer.from(b64, 'base64'));
        return;
      }
      if (url.pathname === '/action' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body || !body.type) return send(400, { error: 'body must be {"type": ...}' });
        steps++;
        const result = await world.act(body);
        const pose = await world.pose();
        if (pose.held && !everHeld.includes(pose.held)) everHeld.push(pose.held);
        const out = { result, steps };
        if (url.searchParams.get('observe') === '1') out.observation = await buildObservation();
        return send(200, out);
      }
      if (url.pathname === '/status') {
        if (!current) return send(404, { error: 'no episode' });
        const pose = await world.pose();
        const objects = await world.objects();
        const verdict = judge(current.task, objects, pose, everHeld, rooms);
        return send(200, { done: verdict.ok, reason: verdict.reason, steps });
      }
      if (url.pathname === '/reset' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.task || body.seed) {
          const validIds = TASKS.map((t) => t.id);
          if (body.task && !validIds.includes(body.task)) {
            return send(400, { error: `unknown task "${body.task}". Valid: ${validIds.join(', ')}` });
          }
          const { episodes } = makeEpisodes({ count: validIds.length, seed: body.seed ? Number(body.seed) : null });
          current = body.task ? episodes.find((e) => e.task.id === body.task) : episodes[0];
        }
        if (!current) return send(400, { error: 'no episode' });
        steps = 0;
        everHeld = [];
        rooms = await world.rooms();
        await world.reset({ x: current.spawn.x, z: current.spawn.z, yaw: current.spawn.yaw, tilt: -0.35 });
        await world.clearThinking();
        return send(200, { ok: true, task: current.task.id, title: current.task.title, brief: current.task.brief, floor_plan: layoutFor(current.spawn, rooms) });
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(500, { error: String(e.message || e) });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, setEpisode: (ep) => { current = ep; } });
    });
  });
}
