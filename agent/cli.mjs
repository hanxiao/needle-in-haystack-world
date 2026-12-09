#!/usr/bin/env node
// needle-in-haystack-world agent CLI:
//
//   node agent/cli.mjs serve [--port 8099] [--task onion|mail|needle] [--seed 2]
//   node agent/cli.mjs run   --endpoint <url> --model <name> --key $KEY [--api openai|anthropic]
//                            [--task onion] [--tasks 1] [--steps 85] [--seed 2] [--thinking on] [--out demo.mp4]
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openWorld } from './world.mjs';
import { makeModel } from './model.mjs';
import { makeEpisodes, TASKS } from './tasks.mjs';
import { playRun } from './runner.mjs';
import { serveAgentApi } from './serve.mjs';

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    endpoint: { type: 'string' },
    api: { type: 'string', default: 'openai' },
    model: { type: 'string' },
    key: { type: 'string', default: process.env.NIHW_API_KEY || process.env.OPENAI_API_KEY || '' },
    header: { type: 'string', multiple: true, default: [] },
    tasks: { type: 'string', default: '3' },
    steps: { type: 'string', default: '60' },
    seed: { type: 'string' },
    out: { type: 'string', default: 'demo.mp4' },
    dir: { type: 'string' },
    port: { type: 'string', default: '8099' },
    task: { type: 'string' },
    spawn: { type: 'string' },
    label: { type: 'string' },
    headless: { type: 'string', default: '1' },
    thinking: { type: 'string', default: 'off' },
    'thinking-budget': { type: 'string', default: '1024' },
    json: { type: 'string' },
  },
});

const cmd = positionals[0] || 'serve';
const seed = v.seed ? Number(v.seed) : null;
const count = Math.max(1, Number(v.tasks) || 3);
const { seed: usedSeed, episodes } = makeEpisodes({ count, seed });

if (v.task) {
  const validIds = TASKS.map((t) => t.id);
  if (!validIds.includes(v.task)) {
    console.error(`unknown --task "${v.task}". Valid tasks: ${validIds.join(', ')}`);
    process.exit(2);
  }
  const keep = episodes.filter((e) => e.task.id === v.task);
  if (!keep.length) {
    const one = makeEpisodes({ count: validIds.length, seed: usedSeed }).episodes.find((e) => e.task.id === v.task);
    if (one) keep.push(one);
  }
  episodes.length = 0;
  episodes.push(...keep);
}
if (v.spawn) {
  const [x, z, yaw] = v.spawn.split(',').map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    console.error(`invalid --spawn "${v.spawn}". Expected "x,z" or "x,z,yaw".`);
    process.exit(2);
  }
  for (const e of episodes) e.spawn = { x, z, yaw: Number.isFinite(yaw) ? yaw : 0, room: 'pinned' };
}

function modelLabel(m) {
  if (v.label) return v.label;
  return m ? m.name : '';
}

async function run() {
  if (!v.endpoint || !v.model) {
    console.error('usage: node agent/cli.mjs run --endpoint <url> --model <name> [--key <key>] [--api openai|anthropic]');
    process.exit(2);
  }
  const headers = Object.fromEntries(
    v.header.map((h) => {
      const i = h.indexOf(':');
      return [h.slice(0, i).trim(), h.slice(i + 1).trim()];
    })
  );
  const model = makeModel({
    endpoint: v.endpoint,
    api: v.api,
    model: v.model,
    key: v.key,
    headers,
    thinking: v.thinking,
    thinkingBudget: Number(v['thinking-budget']),
  });
  const dir = v.dir || `.agent-runs/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  mkdirSync(dir, { recursive: true });
  const out = v.out === 'none' ? null : resolve(v.out);

  const world = await openWorld({ headless: v.headless !== '0' });
  const logs = [];
  const onLog = (o) => {
    logs.push(o);
    if (o.phase === 'act') console.log(`  [${o.episode}] ${o.action.type} ${JSON.stringify(o.result)}`);
  };
  try {
    const summary = await playRun(world, model, {
      episodes,
      seed: usedSeed,
      out,
      dir,
      maxSteps: Math.max(1, Number(v.steps) || 60),
      onLog,
      modelLabel: modelLabel(model),
    });
    const report = {
      ...summary,
      endpoint: model.endpoint,
      api: model.api,
      video: out,
      frames: `${dir}/frames`,
      steps: logs.filter((l) => l.phase === 'act').length,
      finished: new Date().toISOString(),
    };
    writeFileSync(`${dir}/run.json`, JSON.stringify(report, null, 1));
    if (v.json) writeFileSync(v.json, JSON.stringify(report, null, 1));
    console.log(JSON.stringify(report, null, 1));
  } finally {
    await world.close();
  }
}

async function serve() {
  const world = await openWorld({ headless: v.headless !== '0' });
  const api = await serveAgentApi(world, { port: Number(v.port) || 8099, episode: episodes[0] });
  console.log(`needle-in-haystack-world agent API on http://127.0.0.1:${api.port}/`);
  console.log(`task: ${episodes[0].task.id} — ${episodes[0].task.title} (seed ${usedSeed})`);
  console.log('  GET /help  GET /task  GET /observation  GET /camera/:side.jpg  POST /action  GET /status  POST /reset');
  const stop = async () => { await world.close(); api.server.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (cmd === 'serve') await serve();
else if (cmd === 'run') await run();
else {
  console.log('usage: node agent/cli.mjs serve|run [options]');
  process.exit(cmd === '--help' || cmd === 'help' ? 0 : 2);
}
