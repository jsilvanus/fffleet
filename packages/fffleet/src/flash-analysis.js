// The built-in flash-analysis job type: decodes a video with ffmpeg, measures relative luminance and a
// saturated-red measure for each sampled frame, and returns the flashes it finds as one inline JSON report.
//
// This reports facts (counts, intervals, whether more than three flashes fell in one second). It does not
// decide whether a video passes; that is the consumer's call. The rule is an approximation of WCAG 2.3.1,
// see LIMITATIONS, and has not been validated against a reference clip set.

import { execFile, spawn } from 'node:child_process';
import { INLINE_DEFAULT_MAX_BYTES, INLINE_SCHEME } from './contract.js';
import { FleetError } from './job-record.js';
import { siblingProbe } from './ffprobe.js';
import { stageInput } from './executor.js';

export const FLASH_STANDARD = 'wcag-2.3.1';
/** A change counts when it is at least this much of the maximum relative luminance (1.0). */
const STEP = 0.1;
/** The darker state of a flash must be below this relative luminance. */
const DARK_LIMIT = 0.8;
const MAX_FLASHES_PER_SECOND = 3;
const OPTION_KEYS = new Set(['standard', 'sampleFps', 'width', 'maxSeconds']);

export const LIMITATIONS = Object.freeze([
  'sampled at sampleFps; a flash shorter than the sample spacing can be missed',
  'frames are scaled to width before measuring, so small high-contrast areas can average out',
  'the whole frame is measured; the WCAG flash-area limit is not applied, so the report is conservative',
  'overlapping pairs of changes are each counted as a flash, so the count can exceed the number of visual flashes',
  'the red measure approximates the saturated-red test; the rule is not validated against a reference clip set',
]);

const invalid = message => new FleetError('INVALID_SPEC', message, { status: 422 });

/**
 * Checks the `flash-analysis` payload of a spec and fills in defaults.
 * @param {unknown} input
 */
export function parseFlashOptions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('flash-analysis must be an object');
  for (const key of Object.keys(input)) if (!OPTION_KEYS.has(key)) throw invalid(`flash-analysis.${key} is not a known option`);
  const { standard = FLASH_STANDARD, sampleFps = 25, width = 64, maxSeconds = null } = /** @type {any} */ (input);
  if (standard !== FLASH_STANDARD) throw invalid(`flash-analysis.standard must be "${FLASH_STANDARD}"`);
  if (!Number.isInteger(sampleFps) || sampleFps < 1 || sampleFps > 60) throw invalid('flash-analysis.sampleFps must be an integer from 1 to 60');
  if (!Number.isInteger(width) || width < 16 || width > 512) throw invalid('flash-analysis.width must be an integer from 16 to 512');
  if (maxSeconds !== null && (!Number.isFinite(maxSeconds) || maxSeconds <= 0)) throw invalid('flash-analysis.maxSeconds must be a positive number');
  return { standard, sampleFps, width, maxSeconds };
}

/** sRGB byte to linear light (WCAG relative luminance input). */
const LINEAR = Float64Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/**
 * Mean relative luminance of an RGB24 frame, and the mean of the red luminance of its red-dominant pixels.
 * @param {Uint8Array} frame  rgb24 bytes, pixels * 3 long
 * @param {number} pixels
 */
export function frameMetrics(frame, pixels) {
  let luma = 0;
  let red = 0;
  for (let p = 0; p < pixels * 3; p += 3) {
    const r = frame[p];
    const g = frame[p + 1];
    const b = frame[p + 2];
    luma += 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
    if (r > 0 && r > 2 * Math.max(g, b)) red += 0.2126 * LINEAR[r];
  }
  return { luma: luma / pixels, red: red / pixels };
}

/**
 * Turning points of a series. A swing is a move of at least `step` from one turning point to the next;
 * swings alternate in direction.
 * @param {number[]} series
 * @param {number} [step]
 * @returns {{ from: number, to: number }[]}  indices into series
 */
export function swingsOf(series, step = STEP) {
  const swings = [];
  let turn = 0;
  let dir = 0;
  let ext = 0;
  for (let i = 1; i < series.length; i++) {
    const v = series[i];
    if (dir === 0) {
      if (v - series[turn] >= step) {
        dir = 1;
        ext = i;
      } else if (series[turn] - v >= step) {
        dir = -1;
        ext = i;
      }
      continue;
    }
    if (dir === 1) {
      if (v > series[ext]) ext = i;
      else if (series[ext] - v >= step) {
        swings.push({ from: turn, to: ext });
        turn = ext;
        dir = -1;
        ext = i;
      }
    } else if (v < series[ext]) ext = i;
    else if (v - series[ext] >= step) {
      swings.push({ from: turn, to: ext });
      turn = ext;
      dir = 1;
      ext = i;
    }
  }
  return swings;
}

/**
 * Flashes in a series sampled at `sampleFps`: each pair of consecutive opposing swings of at least `step`
 * whose darker state is below `DARK_LIMIT`. Returns start and end times in seconds, in order.
 * @param {number[]} series
 * @param {number} sampleFps
 */
export function flashesOf(series, sampleFps) {
  const swings = swingsOf(series);
  const flashes = [];
  for (let k = 0; k + 1 < swings.length; k++) {
    const a = swings[k];
    const b = swings[k + 1];
    const darker = Math.min(series[a.from], series[a.to], series[b.to]);
    if (darker < DARK_LIMIT) flashes.push({ start: a.from / sampleFps, end: b.to / sampleFps });
  }
  return flashes;
}

const round3 = n => Math.round(n * 1000) / 1000;

/**
 * Summary of one kind of flash: counts, the most in any one second, and the intervals.
 * @param {{ start: number, end: number }[]} flashes
 */
export function summariseFlashes(flashes) {
  let max = 0;
  let j = 0;
  for (let i = 0; i < flashes.length; i++) {
    while (flashes[i].start - flashes[j].start >= 1) j++;
    max = Math.max(max, i - j + 1);
  }
  return {
    count: flashes.length,
    maxInAnyOneSecond: max,
    exceedsThreePerSecond: max > MAX_FLASHES_PER_SECOND,
    intervals: flashes.map(f => ({ startSeconds: round3(f.start), endSeconds: round3(f.end) })),
  };
}

/**
 * Runs the analysis for one video and returns the report (pure apart from the child processes).
 * Exported so the job type can also be called directly.
 */
export function buildReport(luma, red, options) {
  return {
    standard: options.standard,
    sampleFps: options.sampleFps,
    width: options.width,
    durationSeconds: round3(luma.length / options.sampleFps),
    generalFlashes: summariseFlashes(flashesOf(luma, options.sampleFps)),
    redFlashes: summariseFlashes(flashesOf(red, options.sampleFps)),
    limitations: [...LIMITATIONS],
  };
}

/**
 * The built-in job type `flash-analysis` (batch). Spec:
 *   inputs:  exactly one video (file:, http(s): or s3:)
 *   outputs: exactly one inline output, which receives the report (JSON)
 *   'flash-analysis': { standard?, sampleFps?, width?, maxSeconds? }   the payload is named after the type, see parseFlashOptions
 *
 * @param {import('./types.js').JobSpec & { id: string, 'flash-analysis'?: unknown }} spec
 * @param {import('./executor.js').ExecutorRuntime & { ffprobePath?: string }} rt
 */
export async function runFlashAnalysisJob(spec, rt) {
  const options = parseFlashOptions(spec['flash-analysis'] ?? {});
  if (spec.inputs.length !== 1) throw invalid('a flash-analysis job takes exactly one input');
  if (spec.outputs.length !== 1 || !spec.outputs[0].uri.startsWith(INLINE_SCHEME)) {
    throw invalid('a flash-analysis job takes exactly one inline output, which receives the report');
  }
  const output = spec.outputs[0];

  rt.setState('staging');
  const local = await stageInput(spec.inputs[0], { batch: true, rt, doFetch: rt.fetch ?? globalThis.fetch });
  const source = await probeVideo(rt, local);

  const outW = options.width;
  const outH = Math.max(2, 2 * Math.round((source.height * outW) / source.width / 2));
  const pixels = outW * outH;
  const luma = [];
  const red = [];
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', local, '-an',
    ...(options.maxSeconds ? ['-t', String(options.maxSeconds)] : []),
    '-vf', `fps=${options.sampleFps},scale=${outW}:${outH}:flags=area`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];
  rt.setState('running');
  await decodeFrames(rt.ffmpegPath ?? 'ffmpeg', args, {
    signal: rt.signal,
    frameBytes: pixels * 3,
    onFrame: frame => {
      const m = frameMetrics(frame, pixels);
      luma.push(m.luma);
      red.push(m.red);
    },
  });

  const report = buildReport(luma, red, options);
  const bytes = Buffer.byteLength(JSON.stringify(report));
  const maxBytes = output.maxBytes ?? INLINE_DEFAULT_MAX_BYTES;
  if (bytes > maxBytes) throw new FleetError('OUTPUT_TOO_LARGE', `the report is ${bytes} bytes; its limit is ${maxBytes}`, { details: { bytes, maxBytes } });
  return {
    exitCode: 0,
    outputs: [{ name: output.name, uri: output.uri, bytes, contentType: 'application/json', data: report }],
    stderrTail: null,
  };
}

function probeVideo(rt, file) {
  const probe = rt.ffprobePath ?? siblingProbe(rt.ffmpegPath);
  return new Promise((resolve, reject) => {
    execFile(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file], { signal: rt.signal, timeout: 60000 }, (err, stdout) => {
      if (rt.signal.aborted) return reject(rt.signal.reason);
      if (err) return reject(new FleetError('INPUT_FAILED', `could not read the video: ${err.message}`));
      let stream = null;
      try {
        stream = JSON.parse(stdout).streams?.[0] ?? null;
      } catch {
        // handled below
      }
      if (!stream?.width || !stream?.height) return reject(new FleetError('INPUT_FAILED', 'the input has no video stream'));
      resolve({ width: stream.width, height: stream.height });
    });
  });
}

/** Runs ffmpeg and hands each complete rgb24 frame to onFrame. A trailing partial frame is ignored. */
function decodeFrames(cmd, args, { signal, frameBytes, onFrame }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stderr = '';
    let pending = Buffer.alloc(0);
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.stdout.on('data', chunk => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let off = 0;
      while (pending.length - off >= frameBytes) {
        onFrame(pending.subarray(off, off + frameBytes));
        off += frameBytes;
      }
      pending = pending.subarray(off);
    });
    child.on('error', err => {
      if (signal?.aborted) return reject(signal.reason);
      reject(new FleetError('SPAWN_FAILED', `could not start ${cmd}: ${err.message}`));
    });
    child.on('close', code => {
      if (signal?.aborted) return reject(signal.reason);
      if (code !== 0) return reject(new FleetError('FFMPEG_EXIT', `ffmpeg exited with code ${code}`, { details: { exitCode: code, stderrTail: stderr.slice(-2000) || null } }));
      resolve();
    });
  });
}
