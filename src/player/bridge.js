// Player bridge: a robot-honest observation + action interface for a vision-language
// agent, and a cinema compositor for recording the run.
//
// The agent gets only what the machine has: four head cameras (front/right/left/back),
// a heading, a gripper mass sensor, and the outcome of the last command. No world
// positions, no object list, no minimap. Every action is one of the robot's own inputs:
// drive forward/back along the heading, rotate in place at the 120 deg/s joint limit,
// close or open the gripper. The arm finds the object itself with a short-range ray fan
// from the head, the way a wrist depth sensor would.
//
// The director (this file's other half) is what the recording sees: a god camera over the
// whole apartment, the four feeds, the trajectory and the action log.
import * as THREE from 'three';

const VIEW_W = 640;
const VIEW_H = 480;
const TURN_RATE = (120 * Math.PI) / 180; // rad/s, the robot's own limit
const BOOST = 0.55;
const SPEED = 0.4;

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deg = (r) => (r * 180) / Math.PI;

export function installPlayerBridge(ctx) {
  const { robot, renderSystem, hud, physics, world, rig, camera, state, keys, setSurround } = ctx;
  const { renderer, hudRenderer, scene } = renderSystem;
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
    robot.group.visible = false;
    renderer.setRenderTarget(rt);
    renderer.clear(true, true, true);
    renderer.render(scene, cam);
    renderer.readRenderTargetPixels(rt, 0, 0, VIEW_W, VIEW_H, pixels);
    renderer.setRenderTarget(prevTarget);
    robot.group.visible = prevVisible;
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
        heading_deg: Math.round(deg(robot.yaw)),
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

  // The arm reaches for what the front camera is aimed at: a fine ray grid around its
  // axis, nearest hit by angle to the axis first, then by distance. Payload and reach are
  // the arm's own.
  function findGrab() {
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
        const hit = physics.castRay(head, dir, 0.8, robot);
        if (!hit) continue;
        const o = hit.obj;
        if (o.isStatic || o.mass > robot.arm.maxLiftKg || o.grabbable === false) continue;
        hits.push({ hit, angle: Math.hypot(a, b) + hit.distance * 0.35 });
      }
    }
    hits.sort((a, b) => a.angle - b.angle);
    const seen = new Set();
    for (const { hit } of hits) {
      if (seen.has(hit.obj)) continue;
      seen.add(hit.obj);
      const res = robot.grab(hit.obj);
      if (res && res.ok) return { ok: true, obj: hit.obj, res };
    }
    return { ok: false, nearest: hits.length ? +hits[0].hit.distance.toFixed(2) : null };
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
      const r = findGrab();
      if (r.ok) out = { ok: true, type, mass_kg: +r.obj.mass.toFixed(3), grabbed: true };
      else out = { ok: false, type, reason: 'nothing_in_reach', nearest_m: r.nearest };
    } else if (type === 'release' || type === 'drop') {
      if (robot.arm.held) {
        robot.release();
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
      if (travelled - prev < 0.002) stall++; else stall = 0;
      prev = travelled;
      if (stall > 24) { blocked = true; break; }
      if ((performance.now() - begin) / 1000 > limit) break;
    }
    keys.delete(key);
    if (boost) keys.delete('ShiftLeft');
    return { ok: true, type: back ? 'back' : 'drive', meters: +travelled.toFixed(2), blocked };
  }

  // Rotate in place: the yaw is driven at the joint rate the spec gives (120 deg/s),
  // position untouched.
  async function turn(radians) {
    const total = Math.max(-Math.PI, Math.min(Math.PI, radians * Math.PI / 180 || 0));
    const startYaw = robot.yaw;
    const target = startYaw + total;
    const p = robot.group.position;
    const begin = performance.now();
    const dur = Math.abs(total) / TURN_RATE;
    while (true) {
      await nextFrame();
      const k = Math.min(1, (performance.now() - begin) / 1000 / dur);
      const yaw = startYaw + total * k;
      robot.setPose([p.x, p.y, p.z], yaw);
      rig.state.fpTarget = yaw;
      if (k >= 1) break;
    }
    robot.setPose([p.x, p.y, p.z], target);
    rig.state.fpTarget = target;
    return { ok: true, type: 'turn', deg: +deg(total).toFixed(0), heading_deg: Math.round(deg(robot.yaw)) };
  }

  // ------------------------------------------------------------------ god view + cinema

  // Top-down orthographic camera under the 2.7 m ceiling: a straight-down ray never hits
  // a wall, so this is the floor plan, and the trail (layer 2) shows on it.
  const godCam = new THREE.OrthographicCamera(-5.95, 5.95, 4.25, -4.25, 0.05, 4.0);
  godCam.position.set(0, 2.66, 0);
  godCam.rotation.x = -Math.PI / 2;
  godCam.layers.enable(2);
  godCam.updateMatrixWorld(true);

  const marker = new THREE.Group();
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.17, 0.22, 28),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false })
  );
  const nose = new THREE.Mesh(
    new THREE.ConeGeometry(0.1, 0.26, 3),
    new THREE.MeshBasicMaterial({ color: 0x9ff2ff, depthTest: false, depthWrite: false, toneMapped: false })
  );
  nose.rotation.x = -Math.PI / 2;
  nose.position.set(0, 0, -0.26);
  const fan = new THREE.Mesh(
    new THREE.CircleGeometry(1.6, 40, Math.PI / 2 - Math.PI / 3, (2 * Math.PI) / 3),
    new THREE.MeshBasicMaterial({ color: 0x8fd8ff, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false })
  );
  fan.rotation.x = -Math.PI / 2;
  for (const m of [ring, nose, fan]) {
    m.renderOrder = 30;
    m.layers.set(2);
    marker.add(m);
  }
  marker.traverse((o) => o.layers && o.layers.set(2));
  scene.add(marker);

  // Room names, flat on the floor, layer 2 only.
  const roomLabels = [];
  function labelTexture(text) {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 128;
    const g = c.getContext('2d');
    g.font = '600 54px ui-sans-serif, -apple-system, "Helvetica Neue", Arial';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineWidth = 10;
    g.strokeStyle = 'rgba(20,14,8,0.55)';
    g.strokeText(text, 256, 66);
    g.fillStyle = 'rgba(255,255,255,0.95)';
    g.fillText(text, 256, 66);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }
  for (const room of world.rooms || []) {
    const tex = labelTexture(room.label.replace(' / DINING', ''));
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, toneMapped: false }));
    spr.position.set(room.center[0], 0.05, room.center[2] + 1.15);
    spr.scale.set(2.0, 0.5, 1);
    spr.renderOrder = 25;
    spr.layers.set(2);
    scene.add(spr);
    roomLabels.push(spr);
  }

  // Cinema layout: full-bleed first-person view, a god column on the right.
  const CINEMA = {
    w: 1920,
    h: 1080,
    // First-person pane: the game renders at window size, the pane crops around the camera axis
    // so the reticle sits at the pane's centre rather than under the right-hand column.
    fp: { x: 0, y: 0, w: 1120, h: 1080 },
    col: { x: 1120, y: 0, w: 388, h: 1080 },
    think: { x: 1508, y: 0, w: 412, h: 1080 },
    god: { x: 1132, y: 52, w: 364, h: 255 },
    feeds: [
      { key: 'front', x: 1132, y: 352, w: 180, h: 135 },
      { key: 'right', x: 1316, y: 352, w: 180, h: 135 },
      { key: 'left', x: 1132, y: 489, w: 180, h: 135 },
      { key: 'back', x: 1316, y: 489, w: 180, h: 135 },
    ],
  };

  const cinema = document.createElement('canvas');
  cinema.width = CINEMA.w;
  cinema.height = CINEMA.h;
  cinema.id = 'cinema';
  const cg = cinema.getContext('2d');
  let cinemaOn = false;
  let hudFrame = 0;
  let caption = { task: '', kicker: 'TASK', step: 0, action: '', note: '', status: '', model: '' };
  const FONT = 'ui-sans-serif, -apple-system, "Helvetica Neue", Arial, sans-serif';
  const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';

  function compose() {
    if (!cinemaOn) return;
    cg.fillStyle = '#0a0b0d';
    cg.fillRect(0, 0, CINEMA.w, CINEMA.h);

    if (caption.card) {
      const c = caption.card;
      cg.fillStyle = '#0a0b0d';
      cg.fillRect(0, 0, CINEMA.w, CINEMA.h);
      cg.fillStyle = 'rgba(255,255,255,0.10)';
      cg.fillRect(160, 300, 1600, 1);
      cg.font = `600 20px ${MONO}`;
      cg.fillStyle = 'rgba(159,242,255,0.85)';
      cg.fillText((c.kicker || '').toUpperCase(), 160, 270);
      cg.font = `600 66px ${FONT}`;
      cg.fillStyle = '#ffffff';
      cg.fillText(c.title || '', 160, 390);
      cg.font = `400 25px ${FONT}`;
      cg.fillStyle = 'rgba(255,255,255,0.72)';
      let y = 460;
      for (const line of c.lines || []) {
        if (c.mono) cg.font = `400 23px ${MONO}`;
        cg.fillText(line, 160, y);
        y += 40;
      }
      cg.font = `500 17px ${MONO}`;
      cg.fillStyle = 'rgba(255,255,255,0.35)';
      cg.fillText(c.footer || '', 160, CINEMA.h - 120);
      return;
    }

    // first-person view, cropped to the left pane around the camera axis
    cg.save();
    cg.beginPath();
    cg.rect(0, 0, CINEMA.fp.w, CINEMA.fp.h);
    cg.clip();
    try { cg.drawImage(canvas, CINEMA.fp.w / 2 - CINEMA.w / 2, 0, CINEMA.w, CINEMA.h); } catch { /* ignore */ }
    const grad = cg.createLinearGradient(0, CINEMA.h - 260, 0, CINEMA.h);
    grad.addColorStop(0, 'rgba(6,7,9,0)');
    grad.addColorStop(1, 'rgba(6,7,9,0.78)');
    cg.fillStyle = grad;
    cg.fillRect(0, CINEMA.h - 260, CINEMA.fp.w, 260);
    const top = cg.createLinearGradient(0, 0, 0, 190);
    top.addColorStop(0, 'rgba(6,7,9,0.72)');
    top.addColorStop(1, 'rgba(6,7,9,0)');
    cg.fillStyle = top;
    cg.fillRect(0, 0, CINEMA.fp.w, 190);
    cg.restore();

    // reticle where the head camera looks
    const rx = CINEMA.fp.w / 2;
    const ry = CINEMA.h / 2;
    cg.strokeStyle = 'rgba(255,255,255,0.55)';
    cg.lineWidth = 1.5;
    cg.beginPath();
    cg.arc(rx, ry, 13, 0, Math.PI * 2);
    cg.moveTo(rx - 22, ry); cg.lineTo(rx - 8, ry);
    cg.moveTo(rx + 8, ry); cg.lineTo(rx + 22, ry);
    cg.moveTo(rx, ry - 22); cg.lineTo(rx, ry - 8);
    cg.moveTo(rx, ry + 8); cg.lineTo(rx, ry + 22);
    cg.stroke();

    // columns
    cg.fillStyle = '#0b0c0e';
    cg.fillRect(CINEMA.col.x, 0, CINEMA.col.w + CINEMA.think.w, CINEMA.h);
    cg.fillStyle = 'rgba(255,255,255,0.07)';
    cg.fillRect(CINEMA.col.x, 0, 1, CINEMA.h);
    cg.fillRect(CINEMA.think.x, 0, 1, CINEMA.h);

    // god view
    const g = CINEMA.god;
    try { cg.drawImage(hudRenderer.domElement, g.x * dpr(), g.y * dpr(), g.w * dpr(), g.h * dpr(), g.x, g.y, g.w, g.h); } catch { /* ignore */ }
    cg.strokeStyle = 'rgba(255,255,255,0.16)';
    cg.lineWidth = 1;
    cg.strokeRect(g.x + 0.5, g.y + 0.5, g.w - 1, g.h - 1);

    // feeds
    for (const f of CINEMA.feeds) {
      try { cg.drawImage(hudRenderer.domElement, f.x * dpr(), f.y * dpr(), f.w * dpr(), f.h * dpr(), f.x, f.y, f.w, f.h); } catch { /* ignore */ }
      cg.strokeStyle = 'rgba(255,255,255,0.12)';
      cg.strokeRect(f.x + 0.5, f.y + 0.5, f.w - 1, f.h - 1);
      cg.fillStyle = 'rgba(6,7,9,0.62)';
      cg.fillRect(f.x + 1, f.y + 1, 68, 22);
      cg.font = `600 12px ${MONO}`;
      cg.fillStyle = 'rgba(255,255,255,0.85)';
      cg.fillText(f.key.toUpperCase(), f.x + 10, f.y + 16);
    }

    // labels
    cg.font = `600 12px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.5)';
    cg.fillText('GOD VIEW · FULL APARTMENT', g.x + 2, g.y - 16);
    cg.fillText('ROBOT CAMERAS · 120° EACH', CINEMA.feeds[0].x + 2, CINEMA.feeds[0].y - 14);

    // telemetry under the feeds
    const tx = CINEMA.col.x + 14;
    let ty = 668;
    cg.font = `600 12px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.4)';
    cg.fillText('TELEMETRY', tx, ty - 18);
    const rows = caption.telemetry || [];
    for (const [k, v] of rows) {
      cg.font = `500 12px ${MONO}`;
      cg.fillStyle = 'rgba(255,255,255,0.42)';
      cg.fillText(k, tx, ty);
      cg.font = `600 16px ${MONO}`;
      cg.fillStyle = 'rgba(255,255,255,0.88)';
      cg.fillText(String(v), tx + 96, ty);
      ty += 30;
    }
    // trail legend
    ty += 10;
    cg.font = `500 12px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.42)';
    cg.fillText('TRAIL', tx, ty);
    const bar = cg.createLinearGradient(tx + 96, 0, tx + 260, 0);
    bar.addColorStop(0, '#00e5ff');
    bar.addColorStop(0.5, '#ffd166');
    bar.addColorStop(1, '#ff3d81');
    cg.fillStyle = bar;
    cg.fillRect(tx + 96, ty - 7, 164, 6);
    cg.font = `500 12px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.35)';
    cg.fillText('slow', tx + 96, ty + 18);
    cg.fillText('fast', tx + 232, ty + 18);

    drawThinking();

    // task header
    cg.font = `600 13px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.45)';
    cg.fillText(caption.kicker || 'TASK', 40, 60);
    cg.font = `600 36px ${FONT}`;
    cg.fillStyle = '#ffffff';
    cg.fillText(caption.task || '', 40, 104);
    cg.font = `500 15px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.6)';
    cg.fillText(caption.status || '', 40, 134);

    // action + model line, bottom left
    cg.font = `600 13px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.45)';
    cg.fillText('ACTION', 40, CINEMA.h - 122);
    cg.font = `600 32px ${MONO}`;
    cg.fillStyle = '#9ff2ff';
    cg.fillText(caption.action || '—', 40, CINEMA.h - 82);
    if (caption.note) {
      cg.font = `400 19px ${FONT}`;
      cg.fillStyle = 'rgba(255,255,255,0.75)';
      const note = caption.note.length > 96 ? caption.note.slice(0, 95) + '…' : caption.note;
      cg.fillText(note, 40, CINEMA.h - 46);
    }
    cg.font = `500 13px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.35)';
    cg.fillText(caption.model || '', 40, CINEMA.h - 16);
  }

  function dpr() { return Math.min(window.devicePixelRatio || 1, 2); }

  // ---------------------------------------------------------------- thinking trace
  // The trace arrives whole from the model; it is revealed at a reading pace so the panel
  // streams instead of popping, and it scrolls up as it grows.
  const traces = [];
  function pushTrace(step, text) {
    if (!text) return;
    traces.push({ step, text: String(text).replace(/\s+/g, ' ').trim(), at: performance.now() });
    while (traces.length > 3) traces.shift();
  }

  function wrapText(text, maxW, font) {
    cg.font = font;
    const out = [];
    for (const para of String(text).split('\n')) {
      let line = '';
      for (const word of para.split(' ')) {
        const t = line ? `${line} ${word}` : word;
        if (cg.measureText(t).width > maxW && line) {
          out.push(line);
          line = word;
        } else {
          line = t;
        }
      }
      out.push(line);
    }
    return out;
  }

  function drawThinking() {
    const t = CINEMA.think;
    const pad = 24;
    const x = t.x + pad;
    const w = t.w - pad * 2;
    const topY = 108;
    const bottomY = CINEMA.h - 36;
    const lineH = 21;
    const maxLines = Math.floor((bottomY - topY) / lineH);
    const now = performance.now();

    cg.font = `600 12px ${MONO}`;
    cg.fillStyle = 'rgba(255,255,255,0.42)';
    const live = traces.length > 0;
    cg.fillText(live ? 'THINKING TRACE' : 'INTENT', x, 64);
    cg.fillStyle = live ? 'rgba(159,242,255,0.85)' : 'rgba(255,255,255,0.25)';
    cg.beginPath();
    cg.arc(x + w - 6, 60, 3.5, 0, Math.PI * 2);
    cg.fill();
    if (traces.length) {
      cg.font = `500 12px ${MONO}`;
      cg.fillStyle = 'rgba(255,255,255,0.3)';
      const last = traces[traces.length - 1];
      cg.fillText(`step ${last.step}`, x + w - 84, 64);
    }

    // Build the visible lines, newest trace last, older ones dimmer.
    const lines = [];
    if (traces.length) {
      traces.forEach((tr, i) => {
        const age = traces.length - 1 - i;
        const reveal = Math.max(0, Math.floor(((now - tr.at) / 1000) * 340));
        const shown = tr.text.slice(0, reveal);
        lines.push({ kind: 'step', text: `· step ${tr.step}`, alpha: 0.28 });
        for (const l of wrapText(shown, w, `400 15px ${FONT}`)) {
          lines.push({ kind: 'body', text: l, alpha: age === 0 ? 0.9 : age === 1 ? 0.45 : 0.24 });
        }
      });
    } else if (caption.note) {
      for (const l of wrapText(caption.note, w, `400 16px ${FONT}`)) {
        lines.push({ kind: 'body', text: l, alpha: 0.7 });
      }
    }

    const start = Math.max(0, lines.length - maxLines);
    let y = topY + Math.max(0, maxLines - (lines.length - start)) * lineH;
    for (let i = start; i < lines.length; i++) {
      const l = lines[i];
      cg.font = l.kind === 'step' ? `600 12px ${MONO}` : `400 15px ${FONT}`;
      cg.fillStyle = `rgba(255,255,255,${l.alpha})`;
      cg.fillText(l.text, x, y);
      y += l.kind === 'step' ? 15 : lineH;
    }
  }

  function cinemaLayout() {
    return {
      panels: CINEMA.feeds.map((f) => ({ key: f.key, x: f.x, y: f.y, w: f.w, h: f.h })),
      map: { ...CINEMA.god },
    };
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!cinemaOn) return;
    marker.position.set(robot.group.position.x, 0.045, robot.group.position.z);
    marker.rotation.y = robot.yaw;
    hudFrame++;
    if (hudFrame % 2 === 0) {
      hudRenderer.setScissorTest(false);
      renderSystem.renderHud(robot, cinemaLayout(), godCam);
    }
  }
  requestAnimationFrame(loop);

  function setCinema(on) {
    cinemaOn = !!on;
    document.body.classList.toggle('cinema', cinemaOn);
    if (on) {
      if (cinema.parentElement !== document.body) document.body.appendChild(cinema);
      setSurround(false);
      cinema.style.display = 'block';
      hudRenderer.domElement.style.opacity = '0';
      hudRenderer.domElement.style.pointerEvents = 'none';
    } else {
      cinema.style.display = 'none';
      hudRenderer.domElement.style.opacity = '';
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
    // One episode: robot on a spawn pose, clutter back where it started, camera back to the eye.
    resetEpisode(ep = {}) {
      if (robot.arm.held) robot.release();
      physics.resetDynamic();
      const x = Number.isFinite(ep.x) ? ep.x : -3.6;
      const z = Number.isFinite(ep.z) ? ep.z : -1.2;
      const yaw = Number.isFinite(ep.yaw) ? ep.yaw : -Math.PI / 2;
      robot.setPose([x, 0, z], yaw);
      rig.setMode('first');
      rig.state.yaw = yaw;
      rig.state.fpTarget = yaw;
      rig.state.initialized = false;
      setTilt(Number.isFinite(ep.tilt) ? ep.tilt : -0.35);
      state.cinemaThird = false;
      window.__APP__?.trail?.clear();
      return { x, z, yaw };
    },
    view(mode) {
      // Recording direction: first person for driving, third person for arm work.
      if (mode === 'third') {
        rig.setMode('third');
        rig.state.yaw = robot.yaw + 0.9;
        rig.state.pitch = 0.26;
        rig.state.dist = 1.35;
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
    },
    thinking(step, text) {
      pushTrace(step, text);
    },
    clearThinking() {
      traces.length = 0;
    },
    frame() {
      compose();
      return cinema.toDataURL('image/jpeg', 0.86);
    },
    framePath() { return cinema; },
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
