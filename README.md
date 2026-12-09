# needle-in-haystack-world

A messy six-room apartment you explore as a 7 kg sweeper robot with a 3-DOF arm and 360° vision. Everything has weight.

Live: <https://hanxiao.io/needle-in-haystack-world/>  
Agent skill guide: [`agents.md`](agents.md) (<https://hanxiao.io/needle-in-haystack-world/agents.md>)

![Screenshot](docs/screenshot.png)

## For Agents (One Line)

**Option 1: Give any autonomous agent the HTTP API** (same flow as `jy-crpg-bench`):

```bash
npm install && npm run build && npm run agent:serve -- --task onion --seed 2
```

Then give your agent one line:

> Read `agents.md` (or `GET http://127.0.0.1:8099/help`) and complete the task on `http://127.0.0.1:8099`.

**Option 2: Point any OpenAI- or Anthropic-compatible model endpoint at the world and record an MP4 in one line:**

```bash
npm run agent:run -- --endpoint https://api.example.com/v1 --model my-model --key "$API_KEY" --task onion --seed 2 --steps 85 --thinking on --out demo.mp4
```

Tasks: `onion` (carry the 150 g onion from the kitchen to the living room), `mail` (fetch an envelope from the hallway), `needle` (find the 1.2 g sewing needle). Omit `--task` to run all three from a seed.

## Stack

- three.js 0.187 (WebGL2, PBR, shadow maps, procedural textures)
- Rapier 0.21 (`@dimforge/rapier3d-compat`, WASM inlined): rigid bodies, real kg masses (177/177 audited), fixed-joint grasping, kinematic character controller with a custom 45 N traction push model
- Vite 8 + `vite-plugin-singlefile` → one self-contained `dist/index.html` (~5.0 MB, no external assets)

## Controls (Human Play)

| Input | Action |
| --- | --- |
| `W A S D` | drive (camera-relative, differential drive) |
| `Shift` | boost (0.55 m/s) |
| drag mouse | orbit camera |
| move mouse | aim / highlight objects |
| wheel | zoom |
| click / `Space` | grab, place, or push |
| `V` | first / third person |
| `C` | toggle 360° feeds |
| `L` | day / night |
| `H` | toggle hint |
| `R` | reset |

The robot is a 7 kg sweeper base (350 mm, 2 driven 70 mm wheels + caster, 0.40 m/s, 0.55 m/s boost, 45 N traction) with a 3-DOF arm (0.5 kg payload, 0.34 m reach, 320°/s joints). It can lift light floor/low-table items (mug, book, onion, mail, needle) and push lighter movable obstacles (5.5 kg dining chairs, boxes, trash bin, laundry basket) aside while heavy furniture (sofa 85 kg, fridge 95 kg, wardrobe 120 kg) stays put.

## Develop

```bash
npm install
npm run dev            # http://127.0.0.1:5173/
npm run build          # dist/index.html (single file)
npm run serve          # serve dist at http://127.0.0.1:4173/
node qa/functional/run.mjs
node qa/physics/run.mjs
```

## Deploy

The built single file and `agents.md` are published into `hanxiao/hanxiao.github.io` under `needle-in-haystack-world/`:

```bash
node tools/deploy.mjs
```

## Layout

```
agents.md    concise skill guide for AI agents (also served at GET /help)
agent/       agent HTTP server, model runner, CDP screencast recorder, tasks & judge
src/core/    engine: physics, materials, renderer, camera, config
src/world/   apartment shell, furniture, clutter
src/robot/   rover model, drive controller, arm IK, 360° cameras
src/player/  robot-honest observation/action bridge + recording HUD controller
src/ui/      native HTML HUD + translucent thinking stream overlay
src/main.js  input, fixed-step loop, interaction, QA hooks
qa/          automated functional (76 gates) + physics (58 checks) suites
```
