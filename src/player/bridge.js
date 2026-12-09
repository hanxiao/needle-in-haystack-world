// Player bridge: a robot-honest observation + action interface for a vision-language
// agent, and a thin recording controller that drives the native HTML HUD + translucent
// thinking stream overlay.
//
// The agent gets only what the machine has: four head cameras (front/right/left/back),
// a compass heading, a gripper mass sensor, and the outcome of the last command. No world
// positions, no object list, no minimap. Every action is one of the robot's own inputs:
// drive forward/back along the heading, rotate in place at the 120 deg/s joint limit,
// tilt the front camera, close or open the gripper.
import * as THREE from 'three';

const VIEW_W = 640;
const VIEW_H = 480;
const TURN_RATE = (120 * Math.PI) / 180; // rad/s, the robot's own limit
const BOOST = 0.55;
const SPEED = 0.4;

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deg = (r) => (r * 180) / Math.PI;
const bearingDeg = (yaw) => ((360 - Math.round(deg(yaw))) % 360 + 360) % 360;

async function waitFrames(ms) {
  const begin = performance.now();
  while (performance.now() - begin < ms) await nextFrame();
}

export function installPlayerBridge(ctx) {
  const { robot, renderSystem, hud, physics, world, rig, state, keys, setSurround, hoverMarker } = ctx;
  const { renderer, scene } = renderSystem;
  const canvas = renderer.domElement;

  // ------------------------------------------------------------------ observation

  const rt = new THREE.WebGLRenderTarget(VIEW_W, VIEW_H, { stencilBuffer: false });
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  const pixels = new Uint8Array(VIEW_W * VIEW_H * 4);
  const img = new ImageData(VIEW_W, VIEW_H);
  const view2d = document.createElement('canvas');
  view2d.width = VIEW_W;
  view2d.height = VIEW_H;
  const vctx = view2d.getContext('2d');

  function shoot(cam) {
    const prevTarget = renderer.getRenderTarget();
    const prevVisible = robot.group.visible;
    const prevMarker = hoverMarker ? hoverMarker.visible : false;
    robot.group.visible = false;
    if (hoverMarker) hoverMarker.visible = false;
    renderer.setRenderTarget(rt);
    renderer.clear(true, true, true);
    renderer.render(scene, cam);
    renderer.readRenderTargetPixels(rt, 0, 0, VIEW_W, VIEW_H, pixels);
    renderer.setRenderTarget(prevTarget);
    robot.group.visible = prevVisible;
    if (hoverMarker) hoverMarker.visible = prevMarker;
    const row = VIEW_W * 4;
    for (let y = 0; y < VIEW_H; y++) {
      const src = (VIEW_H - 1 - y) * row;
      img.data.set(pixels.subarray(src, src + row), y * row);
    }
    vctx.putImageData(img, 0, 0);
    return view2d.toDataURL('image/jpeg', 0.85);
  }

  function observe() {
    const cams = robot.cameras;
    const views = {
      front: shoot(cams.front),
      right: shoot(cams.right),
      left: shoot(cams.left),
      back: shoot(cams.back),
    };
    const st = robot.getState();
    return {
      views,
      state: {
        heading_deg: bearingDeg(robot.yaw),
        front_camera_tilt_deg: Math.round(deg(frontTilt)),
        gripper: st.held
          ? { holding: true, mass_kg: +st.held.mass.toFixed(3) }
          : { holding: false, mass_kg: 0 },
        last_action: lastResult,
        t: +((performance.now() - t0) / 1000).toFixed(1),
      },
    };
  }

  // ------------------------------------------------------------------ actions

  let lastResult = null;
  const t0 = performance.now();

  // The front camera sits on a pitch servo: the arm reaches for whatever it is aimed at.
  let frontTilt = 0; // radians, negative is down

  function setTilt(radians) {
    frontTilt = robot.setCameraTilt(radians);
  }

  // Rays out to 2.5 m so the arm can report the horizontal distance to the nearest liftable
  // thing along the front camera axis; it only takes what its arm surface reach covers.
  const GRAB_REACH = 0.85;
  const GRAB_SENSE = 2.5;
  function grabCandidates() {
    const head = robot.getHeadPosition(new THREE.Vector3());
    const cam = robot.cameras.front;
    cam.updateMatrixWorld(true);
    const fwd = cam.getWorldDirection(new THREE.Vector3());
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    const dir = new THREE.Vector3();
    const hits = [];
    for (let dy = -30; dy <= 30; dy += 2.5) {
      for (let dp = -30; dp <= 30; dp += 2.5) {
        const a = (dy * Math.PI) / 180;
        const b = (dp * Math.PI) / 180;
        dir.copy(fwd).addScaledVector(right, Math.tan(a)).addScaledVector(up, Math.tan(b)).normalize();
        const hit = physics.castRay(head, dir, GRAB_SENSE, robot);
        if (!hit) continue;
        const o = hit.obj;
        if (o.isStatic || o.mass > robot.arm.maxLiftKg || o.grabbable === false) continue;
        hits.push({ hit, angle: Math.hypot(a, b) + hit.distance * 0.35 });
      }
    }
    hits.sort((a, b) => a.angle - b.angle);
    const seen = new Set();
    const out = [];
    for (const { hit } of hits) {
      if (seen.has(hit.obj)) continue;
      seen.add(hit.obj);
      const horiz = robot.arm.horizontalSurfaceDistance(hit.obj, robot.group.position);
      out.push({ obj: hit.obj, distance: hit.distance, horiz });
    }
    return out;
  }

  async function doGrab() {
    const cands = grabCandidates();
    if (!cands.length) return { ok: false, type: 'grab', reason: 'nothing_in_reach', nearest_m: null };
    const nearest = +Math.min(...cands.map((c) => c.horiz)).toFixed(2);
    let first = true;
    let tried = 0;
    for (const { obj, distance } of cands) {
      if (distance > GRAB_REACH) continue;
      if (!robot.canReachObject(obj)) continue;
      await reachFor(obj, first ? 520 : 180);
      first = false;
      tried++;
      const res = robot.grab(obj);
      if (res && res.ok) {
        // Hold through the carry-lift animation so the pickup reads smoothly on video.
        await waitFrames(340);
        return { ok: true, type: 'grab', mass_kg: +obj.mass.toFixed(3), grabbed: true };
      }
    }
    // Brief reach attempt toward the closest candidate so even a miss animates visibly.
    if (nearest <= 0.75) {
      await reachFor(cands[0].obj, 260);
      await waitFrames(180);
    }
    return tried
      ? { ok: false, type: 'grab', reason: 'out_of_reach', nearest_m: nearest }
      : { ok: false, type: 'grab', reason: 'nothing_in_reach', nearest_m: nearest };
  }

  // Swing the arm to the object over a few frames before the joint closes.
  async function reachFor(obj, ms = 520) {
    const t = obj.body.translation();
    const c = new THREE.Vector3(t.x, t.y, t.z);
    const begin = performance.now();
    while (performance.now() - begin < ms) {
      state.forcedAim = c.clone();
      await nextFrame();
    }
  }

  async function act(cmd) {
    const c = cmd || {};
    const type = c.type || c.action;
    let out = { ok: false, type };

    if (type === 'drive' || type === 'forward' || type === 'back') {
      const back = type === 'back' || c.dir === 'back' || c.direction === 'back';
      const meters = Math.max(0.02, Math.min(8, Number(c.meters ?? c.distance ?? 1)));
      out = await drive(back, meters, !!c.boost);
    } else if (type === 'face') {
      const bearing = ((Number(c.bearing ?? c.deg ?? 0) % 360) + 360) % 360;
      const targetYaw = ((360 - bearing) * Math.PI) / 180;
      const delta = Math.atan2(Math.sin(targetYaw - robot.yaw), Math.cos(targetYaw - robot.yaw));
      const r = await turn((delta * 180) / Math.PI);
      out = { ok: true, type: 'face', bearing: Math.round(bearing), heading_deg: r.heading_deg };
    } else if (type === 'turn') {
      out = await turn(Number(c.deg ?? c.degrees ?? 0));
    } else if (type === 'tilt') {
      const target = Math.max(-60, Math.min(15, Number(c.deg ?? c.degrees ?? 0)));
      const from = frontTilt;
      const to = (target * Math.PI) / 180;
      const begin = performance.now();
      const dur = (Math.abs(to - from) / ((90 * Math.PI) / 180)) * 1000;
      while (true) {
        await nextFrame();
        const k = dur > 0 ? Math.min(1, (performance.now() - begin) / dur) : 1;
        setTilt(from + (to - from) * k);
        if (k >= 1) break;
      }
      out = { ok: true, type, tilt_deg: target };
    } else if (type === 'grab') {
      out = await doGrab();
    } else if (type === 'release' || type === 'drop') {
      if (robot.arm.held) {
        robot.release();
        await waitFrames(300);
        out = { ok: true, type, released: true };
      } else out = { ok: false, type, reason: 'gripper_empty' };
    } else if (type === 'wait') {
      await sleep(Math.min(5, Number(c.sec ?? c.seconds ?? 1)) * 1000);
      out = { ok: true, type };
    } else {
      out = { ok: false, type, reason: 'unknown_action' };
    }
    lastResult = out.ok ? out.type : `${out.type}:${out.reason || 'failed'}`;
    return out;
  }

  async function drive(back, meters, boost) {
    const key = back ? 'KeyS' : 'KeyW';
    if (boost) keys.add('ShiftLeft');
    keys.add(key);
    const start = robot.group.position.clone();
    const dirv = new THREE.Vector3(-Math.sin(robot.yaw), 0, -Math.cos(robot.yaw)).multiplyScalar(back ? -1 : 1);
    const speed = boost ? BOOST : SPEED;
    const limit = meters / speed + 1.2;
    const begin = performance.now();
    let travelled = 0;
    let stall = 0;
    let prev = 0;
    let blocked = false;
    while (true) {
      await nextFrame();
      const p = robot.group.position;
      travelled = Math.max(0, (p.x - start.x) * dirv.x + (p.z - start.z) * dirv.z);
      if (travelled >= meters) break;
      if (travelled - prev < 0.0008) stall++; else stall = 0;
      prev = travelled;
      if (stall > 32) { blocked = true; break; }
      if ((performance.now() - begin) / 1000 > limit) break;
    }
    keys.delete(key);
    if (boost) keys.delete('ShiftLeft');
    return { ok: true, type: back ? 'back' : 'drive', meters: +travelled.toFixed(2), blocked };
  }

  // Rotate in place at the robot's 120 deg/s joint rate, position untouched.
  async function turn(degrees) {
    const total = Math.max(-Math.PI, Math.min(Math.PI, ((Number(degrees) || 0) * Math.PI) / 180));
    const startYaw = robot.yaw;
    const target = startYaw + total;
    const p = robot.group.position;
    const begin = performance.now();
    const dur = Math.abs(total) / TURN_RATE;
    while (true) {
      await nextFrame();
      const k = dur > 0 ? Math.min(1, (performance.now() - begin) / 1000 / dur) : 1;
      const yaw = startYaw + total * k;
      robot.setPose([p.x, p.y, p.z], yaw);
      rig.state.fpTarget = yaw;
      if (k >= 1) break;
    }
    robot.setPose([p.x, p.y, p.z], target);
    rig.state.fpTarget = target;
    return { ok: true, type: 'turn', deg: +deg(total).toFixed(0), heading_deg: bearingDeg(robot.yaw) };
  }

  // ------------------------------------------------------------------ god view + recording HUD

  // Top-down orthographic camera under the 2.7 m ceiling: shows the full floor plan + trail.
  const godCam = new THREE.OrthographicCamera(-5.95, 5.95, 4.25, -4.25, 0.05, 4.0);
  godCam.position.set(0, 2.66, 0);
  godCam.rotation.x = -Math.PI / 2;
  godCam.layers.enable(2);
  godCam.updateMatrixWorld(true);

  const marker = new THREE.Group();
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.17, 0.23, 28),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false })
  );
  const nose = new THREE.Mesh(
    new THREE.ConeGeometry(0.11, 0.28, 3),
    new THREE.MeshBasicMaterial({ color: 0xf0b35c, depthTest: false, depthWrite: false, toneMapped: false })
  );
  nose.rotation.x = -Math.PI / 2;
  nose.position.set(0, 0, -0.26);
  const fan = new THREE.Mesh(
    new THREE.CircleGeometry(1.6, 40, Math.PI / 2 - Math.PI / 3, (2 * Math.PI) / 3),
    new THREE.MeshBasicMaterial({ color: 0xf0b35c, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false })
  );
  fan.rotation.x = -Math.PI / 2;
  for (const m of [ring, nose, fan]) {
    m.renderOrder = 30;
    m.layers.set(2);
    marker.add(m);
  }
  marker.traverse((o) => o.layers && o.layers.set(2));
  scene.add(marker);

  // Room names centred on each room with a translucent dark pill so white text stays legible
  // over light kitchen tiles, bed linens and bathroom porcelain.
  const roomLabels = [];
  function labelTexture(text) {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 128;
    const g = c.getContext('2d');
    g.font = '600 44px ui-monospace, "SF Mono", Menlo, monospace';
    const tw = Math.min(460, Math.ceil(g.measureText(text).width) + 46);
    const x = (512 - tw) / 2;
    const y = 30;
    const h = 68;
    const r = 10;
    g.fillStyle = 'rgba(10, 12, 16, 0.62)';
    g.beginPath();
    g.moveTo(x + r, y);
    g.lineTo(x + tw - r, y);
    g.quadraticCurveTo(x + tw, y, x + tw, y + r);
    g.lineTo(x + tw, y + h - r);
    g.quadraticCurveTo(x + tw, y + h, x + tw - r, y + h);
    g.lineTo(x + r, y + h);
    g.quadraticCurveTo(x, y + h, x, y + h - r);
    g.lineTo(x, y + r);
    g.quadraticCurveTo(x, y, x + r, y);
    g.closePath();
    g.fill();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = 'rgba(255,255,255,0.96)';
    g.fillText(text, 256, 65);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }
  for (const room of world.rooms || []) {
    const tex = labelTexture(room.label.replace(' / DINING', ''));
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.92, depthTest: false, depthWrite: false, toneMapped: false }));
    spr.position.set(room.center[0], 0.05, room.center[2]);
    spr.scale.set(2.0, 0.5, 1);
    spr.renderOrder = 25;
    spr.layers.set(2);
    scene.add(spr);
    roomLabels.push(spr);
  }

  // ------------------------------------------------------------------ translucent streaming state
  // Single turn at a time: revealed smoothly from top to bottom and auto-scrolled as it fills.
  let cinemaOn = false;
  let caption = { task: '', kicker: '', action: '', note: '', model: '' };
  let trace = null; // { step, text, at, rate }

  function pushTrace(step, text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const rate = Math.max(340, Math.ceil(clean.length / 1.5));
    trace = { step, text: clean, at: performance.now(), rate };
    syncStream();
  }

  function syncStream() {
    if (!cinemaOn) return;
    const modelStr = caption.model ? caption.model : '';
    if (!trace) {
      hud.setStreamView({
        label: 'READY',
        meta: modelStr,
        text: caption.brief || caption.note || '',
        active: false,
      });
      return;
    }
    const elapsed = (performance.now() - trace.at) / 1000;
    const reveal = Math.min(trace.text.length, Math.max(1, Math.floor(elapsed * trace.rate)));
    const metaParts = [];
    if (modelStr) metaParts.push(modelStr);
    metaParts.push(`STEP ${trace.step}`);
    hud.setStreamView({
      label: 'THINKING',
      meta: metaParts.join(' · '),
      text: trace.text.slice(0, reveal),
      active: reveal < trace.text.length,
    });
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!cinemaOn) return;
    if (state.cinemaThird) {
      rig.state.yaw = robot.yaw + 0.9;
      rig.state.pitch = 0.36;
      rig.state.dist = 1.75;
    }
    marker.position.set(robot.group.position.x, 0.045, robot.group.position.z);
    marker.rotation.y = robot.yaw;
    syncStream();
  }
  requestAnimationFrame(loop);

  function setCinema(on) {
    cinemaOn = !!on;
    if (on) {
      setSurround(true);
      state.mapCamera = godCam;
      rig.setMode('third');
      rig.state.yaw = robot.yaw + 0.9;
      rig.state.pitch = 0.36;
      rig.state.dist = 1.75;
      rig.state.initialized = false;
      state.cinemaThird = true;
      hud.setRecording(true);
      syncStream();
    } else {
      state.mapCamera = null;
      state.cinemaThird = false;
      hud.setRecording(false);
      rig.setMode('first');
      rig.state.fpTarget = robot.yaw;
    }
  }

  function roomOf(p) {
    const r = (world.rooms || []).find((rr) => p.x >= rr.bounds.minX && p.x <= rr.bounds.maxX && p.z >= rr.bounds.minZ && p.z <= rr.bounds.maxZ);
    return r ? r.label : null;
  }

  const director = {
    pose() {
      const s = robot.getState();
      return {
        pos: [+s.pos[0].toFixed(3), +s.pos[1].toFixed(3), +s.pos[2].toFixed(3)],
        yaw: +s.yaw.toFixed(3),
        held: s.heldName,
        heldMass: s.held ? +s.held.mass.toFixed(3) : null,
        room: roomOf(robot.group.position),
      };
    },
    rooms: () => (world.rooms || []).map((r) => ({ id: r.id, label: r.label, bounds: r.bounds })),
    objects: () => physics.objects.map((o) => {
      const t = o.body.translation();
      return { name: o.name, mass: o.mass, static: o.isStatic, pos: [t.x, t.y, t.z], room: roomOf(t) };
    }),
    object(name) {
      const o = physics.get(name);
      if (!o) return null;
      const t = o.body.translation();
      return { name: o.name, mass: o.mass, static: o.isStatic, pos: [t.x, t.y, t.z], room: o.room };
    },
    cinema: setCinema,
    resetEpisode(ep = {}) {
      if (robot.arm.held) robot.release();
      physics.resetDynamic();
      const x = Number.isFinite(ep.x) ? ep.x : -3.6;
      const z = Number.isFinite(ep.z) ? ep.z : -1.2;
      const yaw = Number.isFinite(ep.yaw) ? ep.yaw : -Math.PI / 2;
      robot.setPose([x, 0, z], yaw);
      rig.setMode('third');
      rig.state.yaw = yaw + 0.9;
      rig.state.pitch = 0.36;
      rig.state.dist = 1.75;
      rig.state.fpTarget = yaw;
      rig.state.initialized = false;
      setTilt(Number.isFinite(ep.tilt) ? ep.tilt : -0.35);
      state.cinemaThird = true;
      if (cinemaOn) state.mapCamera = godCam;
      window.__APP__?.trail?.clear();
      return { x, z, yaw };
    },
    view(mode) {
      if (mode === 'third') {
        rig.setMode('third');
        rig.state.yaw = robot.yaw + 0.9;
        rig.state.pitch = 0.36;
        rig.state.dist = 1.75;
        rig.state.initialized = false;
        state.cinemaThird = true;
      } else {
        rig.setMode('first');
        rig.state.fpTarget = robot.yaw;
        state.cinemaThird = false;
      }
    },
    look(pitch, dist) {
      rig.state.fpPitch = pitch;
      if (Number.isFinite(dist)) rig.state.dist = dist;
    },
    fps: () => Math.round(window.__APP__?.fps ?? 0),
    caption(next) {
      caption = { ...caption, ...next };
      if (next.card === null) delete caption.card;
      hud.setRecordCaption(next);
      syncStream();
    },
    thinking(step, text) {
      pushTrace(step, text);
    },
    clearThinking() {
      trace = null;
      syncStream();
    },
    flush() {
      syncStream();
      if (cinemaOn) {
        renderSystem.render();
        renderSystem.renderHud(robot, hud.layout(), state.mapCamera);
      }
    },
    frame() {
      director.flush();
      return canvas.toDataURL('image/jpeg', 0.86);
    },
    setPose(pos, yaw) {
      robot.setPose(pos, yaw);
      rig.state.yaw = yaw;
      rig.state.fpTarget = yaw;
      rig.state.initialized = false;
    },
    reset() {
      if (robot.arm.held) robot.release();
      physics.resetDynamic();
      robot.setPose(world.spawn?.pos || [-3.6, 0, -1.2], world.spawn?.yaw ?? 0);
      rig.state.initialized = false;
      if (window.__APP__?.trail) window.__APP__.trail.clear();
    },
    ready: true,
  };

  const player = { observe, act, ready: true };
  setTilt(-0.35);
  return { player, director };
}
