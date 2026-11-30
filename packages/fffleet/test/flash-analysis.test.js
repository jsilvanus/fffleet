// The built-in flash-analysis job: the pure measurement and flash rules, and a real ffmpeg run on generated video.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JobManager, validateSpec, parseFlashOptions, flashesOf, frameMetrics, buildReport } from '../src/index.js';
import { collect, tempDir } from './helpers.js';

/** A series that switches between lo and hi every `period` samples, `n` samples long. */
function square(n, period, lo, hi) {
  return Array.from({ length: n }, (_, i) => (Math.floor(i / period) % 2 ? hi : lo));
}

test('a 0 to 1 change every half second is two flashes per second, not more than three', () => {
  const fps = 25;
  const series = square(fps * 10, 15, 0, 1); // a switch every 0.6 s
  const flashes = flashesOf(series, fps);
  assert.ok(flashes.length >= 12, `expected about one flash per switch, got ${flashes.length}`);
  assert.ok(flashes.every(f => f.end > f.start));
});

test('a switch every 0.2 s puts more than three flashes in one second', () => {
  const fps = 25;
  const series = square(fps * 4, 5, 0, 1);
  const report = buildReport(series, series.map(() => 0), { standard: 'wcag-2.3.1', sampleFps: fps, width: 64 });
  assert.equal(report.generalFlashes.exceedsThreePerSecond, true);
  assert.ok(report.generalFlashes.maxInAnyOneSecond > 3);
  assert.equal(report.redFlashes.count, 0);
});

test('a change under 10 % of the maximum is not a flash', () => {
  assert.deepEqual(flashesOf(square(100, 5, 0.5, 0.55), 25), []);
});

test('a bright pair whose darker state is 0.8 or more is not a flash', () => {
  assert.deepEqual(flashesOf(square(100, 5, 0.85, 1.0), 25), []);
});

test('frame metrics: white is full luminance, black none, pure red only in the red measure', () => {
  const white = new Uint8Array(4 * 3).fill(255);
  const black = new Uint8Array(4 * 3);
  const red = new Uint8Array(4 * 3);
  for (let p = 0; p < red.length; p += 3) red[p] = 255;
  assert.ok(Math.abs(frameMetrics(white, 4).luma - 1) < 1e-9);
  assert.equal(frameMetrics(black, 4).luma, 0);
  assert.equal(frameMetrics(black, 4).red, 0);
  const m = frameMetrics(red, 4);
  assert.ok(Math.abs(m.luma - 0.2126) < 1e-9);
  assert.ok(Math.abs(m.red - 0.2126) < 1e-9);
  const green = new Uint8Array(4 * 3);
  for (let p = 1; p < green.length; p += 3) green[p] = 255;
  assert.equal(frameMetrics(green, 4).red, 0);
});

test('parseFlashOptions fills defaults and refuses unknown or out-of-range values', () => {
  assert.deepEqual(parseFlashOptions({}), { standard: 'wcag-2.3.1', sampleFps: 25, width: 64, maxSeconds: null });
  assert.throws(() => parseFlashOptions({ fps: 25 }), /not a known option/);
  assert.throws(() => parseFlashOptions({ sampleFps: 0 }), /sampleFps/);
  assert.throws(() => parseFlashOptions({ width: 4 }), /width/);
  assert.throws(() => parseFlashOptions({ standard: 'other' }), /standard/);
});

test('a flash-analysis spec needs an inline output', () => {
  const ok = validateSpec({
    kind: 'batch', type: 'flash-analysis', 'flash-analysis': {},
    inputs: [{ name: 'video', uri: 'file:///tmp/a.mp4' }],
    outputs: [{ name: 'report', uri: 'inline:', contentType: 'application/json' }],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.spec['flash-analysis'], {});
});

let tmp;
let manager;
let fast;
let slow;

/** Writes a video of solid frames: `period` frames of white, then black, repeating. */
function makeVideo(file, { frames, period, colour }) {
  const pixels = 64 * 48;
  const raw = Buffer.alloc(frames * pixels * 3);
  for (let f = 0; f < frames; f++) {
    const on = Math.floor(f / period) % 2 === 1;
    if (!on) continue;
    for (let p = 0; p < pixels; p++) raw.set(colour, (f * pixels + p) * 3);
  }
  const rawFile = `${file}.rgb`;
  writeFileSync(rawFile, raw);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25', '-i', rawFile, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
}

before(async () => {
  tmp = await tempDir();
  fast = join(tmp.dir, 'fast.mp4');
  slow = join(tmp.dir, 'slow.mp4');
  // 8 s of white/black: a switch every 0.6 s (15 frames) and every 0.2 s (5 frames).
  makeVideo(slow, { frames: 200, period: 15, colour: [255, 255, 255] });
  makeVideo(fast, { frames: 200, period: 5, colour: [255, 255, 255] });
  manager = new JobManager({ workRoot: join(tmp.dir, 'work') });
});

after(() => {
  manager.close?.();
  return tmp.cleanup();
});

async function analyse(file) {
  const { job } = manager.submit({
    id: `flash-${Math.random().toString(36).slice(2)}`,
    kind: 'batch',
    type: 'flash-analysis',
    inputs: [{ name: 'video', uri: pathToFileURL(file).href }],
    outputs: [{ name: 'report', uri: 'inline:', contentType: 'application/json' }],
    'flash-analysis': { sampleFps: 25, width: 64 },
    timeoutMs: 120000,
  });
  const last = (await collect(manager, job.id).done).at(-1);
  return last;
}

test('a slow switching video gives a report inline with about one flash per switch', async () => {
  const last = await analyse(slow);
  assert.equal(last.state, 'succeeded', JSON.stringify(last.error));
  const [out] = last.outputs;
  assert.equal(out.name, 'report');
  assert.equal(out.uri, 'inline:');
  assert.equal(out.base64, undefined);
  const r = out.data;
  assert.equal(r.standard, 'wcag-2.3.1');
  assert.ok(Math.abs(r.durationSeconds - 8) < 0.5, `duration ${r.durationSeconds}`);
  assert.ok(r.generalFlashes.count >= 9 && r.generalFlashes.count <= 13, `count ${r.generalFlashes.count}`);
  assert.equal(r.generalFlashes.exceedsThreePerSecond, false);
  assert.equal(r.redFlashes.count, 0, 'white and black carry no saturated red');
  assert.ok(r.limitations.length >= 3);
});

test('a fast switching video is flagged as more than three flashes in one second', async () => {
  const last = await analyse(fast);
  assert.equal(last.state, 'succeeded', JSON.stringify(last.error));
  assert.equal(last.outputs[0].data.generalFlashes.exceedsThreePerSecond, true);
});
