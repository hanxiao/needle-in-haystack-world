// Assemble captured frames into the final video: one frame per timestamp, gaps held.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const dir = process.argv[2] || '.run/test1';
const out = process.argv[3] || 'needle-in-haystack-deepseek.mp4';
const FPS = Number(process.env.FPS || 30);

const frames = JSON.parse(readFileSync(`${dir}/frames/frames.json`, 'utf8'));
if (!frames.length) throw new Error('no frames');

// Concat list: every frame with its own duration, idle time compressed to the hold value.
const lines = [];
for (let i = 0; i < frames.length; i++) {
  const f = frames[i];
  const next = frames[i + 1];
  let d = next ? next.t - f.t : 1 / FPS;
  d = Math.min(d, 0.25); // never hold a still frame longer than 250 ms
  d = Math.max(d, 1 / FPS);
  d += f.hold || 0;
  lines.push(`file '${resolve(dir, 'frames', f.file)}'`, `duration ${d.toFixed(4)}`);
}
lines.push(`file '${resolve(dir, 'frames', frames[frames.length - 1].file)}'`);
const listPath = `${dir}/concat.txt`;
writeFileSync(listPath, lines.join('\n') + '\n');

execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'warning',
  '-f', 'concat', '-safe', '0', '-i', listPath,
  '-vf', `fps=${FPS},scale=1920:1080:flags=lanczos,format=yuv420p`,
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '19',
  '-profile:v', 'high', '-level', '4.2', '-movflags', '+faststart',
  '-r', String(FPS), out,
], { stdio: 'inherit' });

const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size', '-show_entries', 'stream=width,height,r_frame_rate,codec_name', '-of', 'json', out]).toString();
console.log(out, probe);
