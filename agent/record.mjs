// Frame recorder: captures live GPU-composited frames via CDP screencast at 30 fps
// while actions and streaming overlays are active, skipping LLM wait time, and encodes H.264.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export class Recorder {
  constructor(dir, fps = 30) {
    this.dir = dir;
    this.fps = fps;
    mkdirSync(`${dir}/frames`, { recursive: true });
    this.n = 0;
    this.t0 = Date.now();
    this.list = [];
    this.busy = false;
    this.lastAt = 0;
    this.capturing = false;
    this.streamStarted = false;
  }

  _write(rawBase64, nowMs) {
    const b64 = rawBase64.includes(',') ? rawBase64.split(',')[1] : rawBase64;
    const file = `f${String(this.n++).padStart(5, '0')}.jpg`;
    writeFileSync(`${this.dir}/frames/${file}`, Buffer.from(b64, 'base64'));
    this.list.push({ file, t: (nowMs - this.t0) / 1000 });
  }

  async _ensureStream(world) {
    if (this.streamStarted || !world.startStream) return;
    this.streamStarted = true;
    const minGap = Math.max(10, Math.floor(1000 / (this.fps + 2)));
    await world.startStream((b64) => {
      if (!this.capturing) return;
      const now = Date.now();
      if (now - this.lastAt < minGap) return;
      this.lastAt = now;
      try {
        this._write(b64, now);
      } catch {
        /* ignore */
      }
    });
  }

  async stop(world) {
    this.capturing = false;
    if (this.streamStarted && world?.stopStream) {
      this.streamStarted = false;
      await world.stopStream();
    }
  }

  async grab(world, minGapMs = 0) {
    if (this.busy) return;
    const now = Date.now();
    if (now - this.lastAt < minGapMs) return;
    this.busy = true;
    this.lastAt = now;
    try {
      const raw = await world.frame();
      this._write(raw, now);
    } catch {
      /* page busy */
    } finally {
      this.busy = false;
    }
  }

  hold(ms) {
    const last = this.list[this.list.length - 1];
    if (last) last.hold = (last.hold || 0) + ms / 1000;
  }

  // Record live frames for `ms` milliseconds so thinking streams and arm settle smoothly.
  async wait(world, ms) {
    await this._ensureStream(world);
    const before = this.n;
    this.lastAt = 0;
    this.capturing = true;
    await new Promise((r) => setTimeout(r, ms));
    this.capturing = false;
    if (this.n === before) await this.grab(world, 0);
  }

  // Record live frames at ~30 fps for the full duration of `promise`.
  async during(world, promise) {
    await this._ensureStream(world);
    const before = this.n;
    this.lastAt = 0;
    this.capturing = true;
    try {
      return await promise;
    } finally {
      this.capturing = false;
      if (this.n === before) await this.grab(world, 0);
    }
  }

  save() {
    writeFileSync(`${this.dir}/frames.json`, JSON.stringify(this.list));
    return this.list.length;
  }
}

export function render(dir, out, fps = 30) {
  const frames = JSON.parse(readFileSync(`${dir}/frames.json`, 'utf8'));
  if (!frames.length) throw new Error('no frames captured');
  const lines = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const next = frames[i + 1];
    let d = next ? next.t - f.t : 1 / fps;
    // Clamp inter-segment pauses (LLM waits) to one frame so playback stays seamless.
    if (d > 0.12) d = 1 / fps;
    d = Math.max(d, 1 / 60) + (f.hold || 0);
    lines.push(`file '${resolve(dir, 'frames', f.file)}'`, `duration ${d.toFixed(4)}`);
  }
  lines.push(`file '${resolve(dir, 'frames', frames[frames.length - 1].file)}'`);
  writeFileSync(`${dir}/concat.txt`, lines.join('\n') + '\n');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', `${dir}/concat.txt`,
    '-vf', `fps=${fps},scale=1920:1080:flags=lanczos,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '20',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-profile:v', 'high', '-level', '4.2', '-movflags', '+faststart',
    '-r', String(fps), out,
  ], { stdio: 'inherit' });
  return out;
}
