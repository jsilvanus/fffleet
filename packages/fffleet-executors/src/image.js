// Image executor (job type "image"): resizes and converts one input into one output per operation.
//
// Spec:
//   inputs:   [{ name: "source", uri }]                    file:, http(s):, or s3:
//   image:    {
//     input?: "source",                                     input name (default "source")
//     density?: 72..1200,                                   for vector input (SVG), default 300
//     operations: [{
//       name: "thumb",                                      output name (1-64 of [A-Za-z0-9_-])
//       resize?: { width?, height?, fit?: "cover"|"contain"|"fill"|"inside"|"outside", withoutEnlargement?: bool },
//       format: "webp" | "png" | "jpeg" | "avif",
//       quality?: 1..100                                    default 80 (not for png)
//     }],
//     analysis?: ["metadata", "dominantColor"]              adds an inline "analysis" output (JSON)
//   }
//   outputs?: [{ name, uri, maxBytes? }]                    one per operation; default inline:
//
// Result: one output per operation with width, height, format and size, plus "analysis" when asked. Inline outputs
// carry base64. Limits (LIMITS below): input pixels, operations per job, output bytes per operation.
//
// sharp is imported inside run(), so the worker process that only dispatches jobs never loads it.
import { ExecutorError, LIMITS as STAGE_LIMITS, checkName, checkOutputLimits, deliver, findInput, intIn, outputFor, stageInput } from './stage.js';

export const LIMITS = {
  ...STAGE_LIMITS,             // maxInputBytes, maxInlineOutputBytes, maxOutputBytes
  maxPixels: 40_000_000,       // sharp limitInputPixels: larger inputs are refused before decoding
  maxOperations: 16,
  maxDimension: 10_000,
};

const FORMATS = {
  webp: { contentType: 'image/webp', apply: (img, q) => img.webp({ quality: q }) },
  avif: { contentType: 'image/avif', apply: (img, q) => img.avif({ quality: q }) },
  jpeg: { contentType: 'image/jpeg', apply: (img, q) => img.jpeg({ quality: q }) },
  png: { contentType: 'image/png', apply: img => img.png() },
};
const FITS = new Set(['cover', 'contain', 'fill', 'inside', 'outside']);

/** Checks the job's image section and returns it in a normalised form. */
export function parseImageSpec(spec) {
  const cfg = spec.image;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ExecutorError('INVALID_SPEC', 'an image job needs an "image" object');
  const ops = Array.isArray(cfg.operations) ? cfg.operations : null;
  if (!ops || ops.length === 0) throw new ExecutorError('INVALID_SPEC', 'image.operations must be a non-empty list');
  if (ops.length > LIMITS.maxOperations) throw new ExecutorError('INVALID_SPEC', `at most ${LIMITS.maxOperations} operations per job`);
  const seen = new Set();
  const operations = ops.map((op, i) => {
    if (!op || typeof op !== 'object') throw new ExecutorError('INVALID_SPEC', `operation ${i} must be an object`);
    const name = checkName(op.name, 'operation');
    if (seen.has(name)) throw new ExecutorError('INVALID_SPEC', `duplicate operation name "${name}"`);
    seen.add(name);
    const format = FORMATS[op.format] ? op.format : null;
    if (!format) throw new ExecutorError('INVALID_SPEC', `operation "${name}": format must be webp, png, jpeg or avif`);
    const quality = intIn(op.quality, 1, 100, 80, `operation "${name}" quality`);
    let resize = null;
    if (op.resize !== undefined && op.resize !== null) {
      const r = op.resize;
      if (typeof r !== 'object') throw new ExecutorError('INVALID_SPEC', `operation "${name}": resize must be an object`);
      if (r.width === undefined && r.height === undefined) throw new ExecutorError('INVALID_SPEC', `operation "${name}": resize needs width or height`);
      const fit = r.fit ?? 'cover';
      if (!FITS.has(fit)) throw new ExecutorError('INVALID_SPEC', `operation "${name}": fit must be one of ${[...FITS].join(', ')}`);
      resize = {
        width: intIn(r.width, 1, LIMITS.maxDimension, undefined, `operation "${name}" width`),
        height: intIn(r.height, 1, LIMITS.maxDimension, undefined, `operation "${name}" height`),
        fit,
        withoutEnlargement: r.withoutEnlargement === true,
      };
    }
    return { name, format, quality, resize };
  });
  const analysis = Array.isArray(cfg.analysis) ? cfg.analysis : [];
  for (const a of analysis) if (a !== 'metadata' && a !== 'dominantColor') throw new ExecutorError('INVALID_SPEC', `unknown analysis "${a}"`);
  return {
    input: typeof cfg.input === 'string' ? cfg.input : 'source',
    density: intIn(cfg.density, 72, 1200, 300, 'density'),
    operations,
    analysis,
  };
}

async function run(spec, rt) {
  const cfg = parseImageSpec(spec);
  const input = findInput(spec, cfg.input);
  // Check the outputs' names and limits before any work is done.
  for (const op of cfg.operations) outputFor(spec, op.name);
  checkOutputLimits(spec);
  const path = await stageInput(input, rt);
  const { default: sharp } = await import('sharp');
  const open = () => sharp(path, { limitInputPixels: LIMITS.maxPixels, density: cfg.density, failOn: 'error' });

  let meta;
  try {
    meta = await open().metadata();
  } catch (err) {
    throw new ExecutorError('INPUT_INVALID', `input "${input.name}" is not a readable image: ${err.message}`);
  }

  const outputs = [];
  for (const op of cfg.operations) {
    rt.signal.throwIfAborted();
    let img = open().rotate();
    if (op.resize) img = img.resize({ ...op.resize, width: op.resize.width, height: op.resize.height });
    const format = FORMATS[op.format];
    const { data, info } = await format.apply(img, op.quality).toBuffer({ resolveWithObject: true });
    const entry = await deliver(outputFor(spec, op.name), data, { contentType: format.contentType, rt });
    outputs.push({ ...entry, width: info.width, height: info.height, format: op.format, size: info.size ?? data.length });
  }

  if (cfg.analysis.length > 0) {
    const data = {};
    if (cfg.analysis.includes('metadata')) {
      data.metadata = { width: meta.width, height: meta.height, format: meta.format, hasAlpha: meta.hasAlpha === true, pages: meta.pages ?? 1 };
    }
    if (cfg.analysis.includes('dominantColor')) {
      const stats = await open().stats();
      const c = stats.dominant ?? { r: Math.round(stats.channels[0].mean), g: Math.round(stats.channels[1].mean), b: Math.round(stats.channels[2].mean) };
      data.dominantColor = { r: c.r, g: c.g, b: c.b, hex: '#' + [c.r, c.g, c.b].map(v => v.toString(16).padStart(2, '0')).join('') };
    }
    const json = Buffer.from(JSON.stringify(data));
    outputs.push({ name: 'analysis', uri: 'inline:', bytes: json.length, contentType: 'application/json', data });
  }
  return { exitCode: 0, outputs, stderrTail: null };
}

export default {
  type: 'image',
  isolate: true,
  memoryMb: 256,
  timeoutMs: 120_000,
  run,
};
