# DeepSeek plays needle-in-a-haystack-world

A vision-language agent drives the 7 kg sweeper robot in `needle-in-haystack-world` and does
household jobs. It sees four head cameras and a gripper mass sensor. It acts through the robot's
own controls. No map, no coordinates, no object list, no minimap.

## The run

- Model: DeepSeek V4.1 Flash, served by the harness's own vLLM as `ds41-r33-apex`
  (`https://34-128-105-175.sslip.io/v1/messages`, Anthropic-compatible, thinking disabled,
  4 images per turn at 640x480).
- Game: the repo's `dist` build, headless Chrome (metal ANGLE), 1920x1080.
- Three jobs in one continuous session: fetch the mail from the hallway, bring the onion back
  from the kitchen, find the sewing needle in the living room.

## What the model can do (the action space)

| action | meaning |
| --- | --- |
| `drive {meters, boost}` | straight ahead on the current heading, closed-loop on wheel odometry |
| `back {meters}` | reverse |
| `turn {deg}` | rotate in place at the robot's 120 deg/s limit, position unchanged |
| `tilt {deg}` | aim the front camera down to -60 deg (pitch servo) |
| `grab` | the arm reaches along the front camera axis, 0.8 m fan, 0.5 kg payload |
| `release` | open the gripper, the object drops at the feet |

## What the model cannot do

`teleport`, `setPose`, `aimAt`, `grabByName`, the object list, the minimap, the third-person
camera, or any world coordinate. The agent loop calls exactly one in-page API, `__PLAYER__.act`,
and the bridge only maps those to `KeyW`/`KeyS`, the yaw target, the front camera pitch and
`Space`. The page's `__APP__.qa` API (teleport, grab-by-name, object positions) is used by the
director and the success checks only, never by the model.

Dead reckoning is the exception by design: heading from a compass, distance from wheel
odometry, both starting at zero. A real differential robot has both; neither tells it where it
is in the flat.

## The observation

Four JPEGs per turn, rendered from the robot's own cameras into an offscreen target at 640x480
(the body hidden, as in the game's own HUD pass), plus a one-line state: heading, front camera
tilt, odometer, gripper mass, last result. The model keeps its own map in a `notes` field.

The front camera's pitch servo is the robot's own (`robot.setCameraTilt`, `qa.tilt`): a 360 rig on
a 0.3 m mast cannot see the floor at the arm's 0.34 m reach without it, and a vision-only agent
was blind at grab range.

## Recording

`src/player/bridge.js` also owns the cinema compositor. Each frame is one 1920x1080 canvas:
first-person view full bleed, a god-view orthographic camera over the whole flat (below the
2.7 m ceiling, so it is a true floor plan) with the game's speed-coded trajectory on layer 2,
the four camera feeds, the task and the action ticker with the model's own one-line intent.
Frames are captured at ~24 fps only while an action executes; idle time is compressed to a
short hold, so the video is gameplay, not waiting.

## Files

- `src/player/bridge.js` — observation, action space, god camera, marker, compositor.
- `src/main.js` — installs the bridge as `window.__PLAYER__` and `window.__DIRECTOR__`.
- `src/core/renderer.js` — `renderHud(robot, layout, mapCamera)` takes the god camera.
- `play/agent.mjs` — the loop: observe, ask the model, act, record, check.
- `play/render.mjs` — frames + timestamps to H.264.
- `play/probe.mjs`, `play/feasible.mjs`, `play/reach-audit.mjs`, `play/look.mjs` — world
  inventory, reachability audit and per-object stand-pose checks used to design the jobs.

## Run it

```
npm run build
PORT=4173 node tools/serve.mjs &
RUN_DIR=.run/run1 node play/agent.mjs        # TASK=1 MAX_STEPS=10 to do one job
node play/render.mjs .run/run1 out.mp4
```
