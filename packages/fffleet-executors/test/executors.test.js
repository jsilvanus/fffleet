import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import executorsDefault, { image, pdf } from '../src/index.js';
import { LIMITS, parseImageSpec } from '../src/image.js';
import { LIMITS as STAGE_LIMITS, findInput, outputLimit, stageInput } from '../src/stage.js';
import { PDF_LIMITS } from '../src/pdf.js';

const exec = promisify(execFile);
let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'fffleet-exec-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

const sharp = async () => (await import('sharp')).default;
const uri = p => pathToFileURL(p).href;

/** A red 400x200 PNG on disk. */
async function redPng(name = 'red.png') {
  const s = await sharp();
  const path = join(dir, name);
  await s({ create: { width: 400, height: 200, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toFile(path);
  return path;
}

/** A minimal PDF with `pages` blank pages of MediaBox `box` (default 612x792 points). */
function makePdf(pages, box = [612, 792]) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(' ')}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i++) objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${box[0]} ${box[1]}] >>`);
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = Buffer.byteLength(out);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

async function pdfFile(pages, name = `doc-${pages}.pdf`, box) {
  const path = join(dir, name);
  await writeFile(path, makePdf(pages, box));
  return path;
}

const rt = (extra = {}) => ({
  workDir: dir,
  signal: new AbortController().signal,
  s3: null,
  fetch: undefined,
  setState() {},
  progress() {},
  stderr() {},
  attachStdin() {},
  transfer() {},
  ...extra,
});

const imageSpec = (path, image, outputs) => ({ id: 'j', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: uri(path) }], image, ...(outputs ? { outputs } : {}) });

async function code(promise) {
  try {
    await promise;
  } catch (err) {
    return err.code;
  }
  return 'no error';
}

async function errorOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

/** A local HTTP server that answers every request with the given chunks; `declare` sets a content-length. */
async function serve(chunks, { declare = false } = {}) {
  const server = createServer((req, res) => {
    if (declare) {
      res.writeHead(200, { 'content-length': String(chunks.reduce((n, c) => n + c.length, 0)) });
      for (const c of chunks) res.write(c);
      res.end();
      return;
    }
    res.writeHead(200);
    for (const c of chunks.slice(0, -1)) res.write(c);
    res.end(chunks.at(-1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/a.png`, close: () => new Promise(resolve => server.close(resolve)) };
}

/** A fresh work directory, so a test can check which files the executor left behind. */
async function freshWork() {
  return mkdtemp(join(dir, 'work-'));
}

test('the package exports both executors as isolated descriptors', () => {
  assert.equal(executorsDefault.length, 2);
  for (const e of [image, pdf]) {
    assert.equal(e.isolate, true);
    assert.equal(typeof e.run, 'function');
  }
  assert.deepEqual(executorsDefault.map(e => e.type).sort(), ['image', 'pdf']);
});

test('image: resizes to WebP and returns width, height, format and size inline', async () => {
  const src = await redPng();
  const spec = imageSpec(src, { operations: [{ name: 'thumb', resize: { width: 100, height: 100, fit: 'inside' }, format: 'webp', quality: 70 }] });
  const res = await image.run(spec, rt());
  const out = res.outputs[0];
  assert.equal(out.name, 'thumb');
  assert.equal(out.format, 'webp');
  assert.equal(out.width, 100);
  assert.equal(out.height, 50);
  assert.equal(out.size, out.bytes);
  const meta = await (await sharp())(Buffer.from(out.base64, 'base64')).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 100);
});

test('image: several operations, and analysis with metadata and dominant colour', async () => {
  const src = await redPng();
  const spec = imageSpec(src, {
    operations: [
      { name: 'small', resize: { width: 50, fit: 'cover', height: 50 }, format: 'jpeg' },
      { name: 'full', format: 'png' },
    ],
    analysis: ['metadata', 'dominantColor'],
  });
  const res = await image.run(spec, rt());
  assert.deepEqual(res.outputs.map(o => o.name), ['small', 'full', 'analysis']);
  assert.equal(res.outputs[0].width, 50);
  assert.equal(res.outputs[0].height, 50);
  assert.equal(res.outputs[1].width, 400);
  const analysis = res.outputs[2].data;
  assert.equal(analysis.metadata.width, 400);
  assert.equal(analysis.metadata.height, 200);
  assert.equal(analysis.metadata.format, 'png');
  assert.ok(analysis.dominantColor.r > 200 && analysis.dominantColor.g < 60, JSON.stringify(analysis.dominantColor));
});

test('image: withoutEnlargement keeps a small source at its size', async () => {
  const src = await redPng();
  const res = await image.run(imageSpec(src, { operations: [{ name: 'big', resize: { width: 1000, withoutEnlargement: true }, format: 'png' }] }), rt());
  assert.equal(res.outputs[0].width, 400);
});

test('image: an output with a file: URI is written, not returned inline', async () => {
  const src = await redPng();
  const target = join(dir, 'written', 'thumb.webp');
  const spec = imageSpec(src, { operations: [{ name: 'thumb', resize: { width: 40 }, format: 'webp' }] }, [{ name: 'thumb', uri: uri(target) }]);
  const res = await image.run(spec, rt());
  assert.equal(res.outputs[0].base64, undefined);
  assert.ok((await stat(target)).size > 0);
  assert.equal(res.outputs[0].bytes, (await stat(target)).size);
});

test('image: an output over its maxBytes is refused', async () => {
  const src = await redPng();
  const spec = imageSpec(src, { operations: [{ name: 'thumb', format: 'png' }] }, [{ name: 'thumb', uri: 'inline:', maxBytes: 10 }]);
  assert.equal(await code(image.run(spec, rt())), 'OUTPUT_TOO_LARGE');
});

test('image: invalid specs are refused before any work', async () => {
  const src = await redPng();
  const bad = [
    {},
    { operations: [] },
    { operations: [{ name: 'a', format: 'gif' }] },
    { operations: [{ name: '../x', format: 'png' }] },
    { operations: [{ name: 'a', format: 'png' }, { name: 'a', format: 'png' }] },
    { operations: [{ name: 'a', format: 'png', resize: {} }] },
    { operations: [{ name: 'a', format: 'png', resize: { width: 10, fit: 'stretch' } }] },
    { operations: [{ name: 'a', format: 'png', quality: 0 }] },
    { operations: Array.from({ length: LIMITS.maxOperations + 1 }, (_, i) => ({ name: `o${i}`, format: 'png' })) },
    { operations: [{ name: 'a', format: 'png' }], analysis: ['exif'] },
  ];
  for (const cfg of bad) assert.equal(await code(image.run(imageSpec(src, cfg), rt())), 'INVALID_SPEC', JSON.stringify(cfg).slice(0, 80));
  assert.throws(() => parseImageSpec({}), /needs an "image" object/);
});

test('image: a file that is not an image is INPUT_INVALID; a missing file is INPUT_FAILED', async () => {
  const text = join(dir, 'not-image.txt');
  await writeFile(text, 'hello');
  assert.equal(await code(image.run(imageSpec(text, { operations: [{ name: 'a', format: 'png' }] }), rt())), 'INPUT_INVALID');
  const missing = join(dir, 'absent.png');
  assert.equal(await code(image.run(imageSpec(missing, { operations: [{ name: 'a', format: 'png' }] }), rt())), 'INPUT_FAILED');
});

test('image: an http(s) input is fetched through rt.fetch', async () => {
  const src = await redPng('fetched-source.png');
  const bytes = await readFile(src);
  const fetchImpl = async () => new Response(bytes, { status: 200 });
  const spec = { id: 'h', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: 'https://example.test/a.png' }], image: { operations: [{ name: 'thumb', resize: { width: 20 }, format: 'png' }] } };
  const res = await image.run(spec, rt({ fetch: fetchImpl }));
  assert.equal(res.outputs[0].width, 20);
});

test('image: an s3 input without S3 settings is refused', async () => {
  const spec = { id: 's', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: 's3://bucket/a.png' }], image: { operations: [{ name: 'a', format: 'png' }] } };
  assert.equal(await code(image.run(spec, rt())), 'UNSUPPORTED_SCHEME');
});

const hasPoppler = await exec('pdfinfo', ['-v']).then(() => true, err => err.code !== 'ENOENT');

test('pdf: pageCount reports the number of pages', { skip: !hasPoppler && 'poppler-utils is not installed' }, async () => {
  const src = await pdfFile(3);
  const res = await pdf.run({ id: 'p', kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: uri(src) }], pdf: { op: 'pageCount' } }, rt());
  assert.equal(res.outputs[0].name, 'info');
  assert.equal(res.outputs[0].data.pageCount, 3);
});

test('pdf: renderPage renders one page as PNG at the requested dpi', { skip: !hasPoppler && 'poppler-utils is not installed' }, async () => {
  const src = await pdfFile(2, 'two.pdf');
  const s = await sharp();
  const at72 = await pdf.run({ id: 'r', kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: uri(src) }], pdf: { op: 'renderPage', page: 2, dpi: 72 } }, rt());
  const m72 = await s(Buffer.from(at72.outputs[0].base64, 'base64')).metadata();
  assert.equal(m72.format, 'png');
  assert.equal(m72.width, 612);
  assert.equal(m72.height, 792);
  const at144 = await pdf.run({ id: 'r2', kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: uri(src) }], pdf: { op: 'renderPage', page: 1, dpi: 144 } }, rt());
  const m144 = await s(Buffer.from(at144.outputs[0].base64, 'base64')).metadata();
  assert.equal(m144.width, 1224);
});

test('pdf: a page past the end, a bad page number, or a bad file fail with their codes', { skip: !hasPoppler && 'poppler-utils is not installed' }, async () => {
  const src = await pdfFile(1, 'one.pdf');
  const input = [{ name: 'document', uri: uri(src) }];
  assert.equal(await code(pdf.run({ id: 'x', kind: 'batch', type: 'pdf', inputs: input, pdf: { op: 'renderPage', page: 5 } }, rt())), 'RENDER_FAILED');
  assert.equal(await code(pdf.run({ id: 'y', kind: 'batch', type: 'pdf', inputs: input, pdf: { op: 'renderPage', page: 0 } }, rt())), 'INVALID_SPEC');
  assert.equal(await code(pdf.run({ id: 'z', kind: 'batch', type: 'pdf', inputs: input, pdf: { op: 'rotate' } }, rt())), 'INVALID_SPEC');
  const junk = join(dir, 'junk.pdf');
  await writeFile(junk, 'not a pdf');
  assert.equal(await code(pdf.run({ id: 'j', kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: uri(junk) }], pdf: { op: 'pageCount' } }, rt())), 'PDF_INVALID');
});

test('input: a file over its maxBytes is refused with INPUT_TOO_LARGE (413)', async () => {
  const src = await redPng();
  const spec = imageSpec(src, { operations: [{ name: 'a', format: 'png' }] });
  spec.inputs[0].maxBytes = 10;
  const err = await errorOf(image.run(spec, rt()));
  assert.equal(err.code, 'INPUT_TOO_LARGE');
  assert.equal(err.status, 413);
});

test('input: a per-spec maxBytes may only lower LIMITS.maxInputBytes, and the default is that limit', async () => {
  const src = await redPng();
  const saved = STAGE_LIMITS.maxInputBytes;
  STAGE_LIMITS.maxInputBytes = 100;
  try {
    const asked = imageSpec(src, { operations: [{ name: 'a', format: 'png' }] });
    asked.inputs[0].maxBytes = 1e12;
    assert.equal(await code(image.run(asked, rt())), 'INPUT_TOO_LARGE');
    const dflt = imageSpec(src, { operations: [{ name: 'a', format: 'png' }] });
    assert.equal(await code(image.run(dflt, rt())), 'INPUT_TOO_LARGE');
    const bad = imageSpec(src, { operations: [{ name: 'a', format: 'png' }] });
    bad.inputs[0].maxBytes = -1;
    assert.equal(await code(image.run(bad, rt())), 'INVALID_SPEC');
  } finally {
    STAGE_LIMITS.maxInputBytes = saved;
  }
  assert.equal(STAGE_LIMITS.maxInputBytes, 256 * 1024 * 1024);
});

test('input: an http(s) input whose content-length is over the limit is refused before the body is read', async () => {
  const work = await freshWork();
  const srv = await serve([Buffer.alloc(1000, 1)], { declare: true });
  try {
    const err = await errorOf(stageInput({ name: 'source', uri: srv.url, maxBytes: 100 }, rt({ workDir: work })));
    assert.equal(err.code, 'INPUT_TOO_LARGE');
    await assert.rejects(stat(join(work, 'in', 'source', 'file.png')), { code: 'ENOENT' });
  } finally {
    await srv.close();
  }
});

test('input: an http(s) body that streams past the limit is stopped, and the partial file is deleted', async () => {
  const work = await freshWork();
  const srv = await serve([Buffer.alloc(80, 1), Buffer.alloc(80, 2)]);
  try {
    const err = await errorOf(stageInput({ name: 'source', uri: srv.url, maxBytes: 100 }, rt({ workDir: work })));
    assert.equal(err.code, 'INPUT_TOO_LARGE');
    await assert.rejects(stat(join(work, 'in', 'source', 'file.png')), { code: 'ENOENT' });
  } finally {
    await srv.close();
  }
});

test('input: an http(s) body within the limit is staged as before', async () => {
  const work = await freshWork();
  const srv = await serve([Buffer.alloc(40, 1), Buffer.alloc(40, 2)]);
  try {
    const path = await stageInput({ name: 'source', uri: srv.url, maxBytes: 100 }, rt({ workDir: work }));
    assert.equal((await stat(path)).size, 80);
  } finally {
    await srv.close();
  }
});

test('input: an s3 object over the limit is deleted after the download and refused', async () => {
  const work = await freshWork();
  const s3 = { getFile: async (_bucket, _key, dest) => writeFile(dest, Buffer.alloc(500, 1)) };
  const input = { name: 'source', uri: 's3://bucket/a.png', maxBytes: 100 };
  const err = await errorOf(stageInput(input, rt({ workDir: work, s3 })));
  assert.equal(err.code, 'INPUT_TOO_LARGE');
  await assert.rejects(stat(join(work, 'in', 'source', 'file.png')), { code: 'ENOENT' });
});

test('input: a file: input over the limit is refused by its size on disk', async () => {
  const src = await redPng();
  const err = await errorOf(stageInput({ name: 'source', uri: uri(src), maxBytes: 10 }, rt()));
  assert.equal(err.code, 'INPUT_TOO_LARGE');
});

test('output: maxBytes is capped at 64 MiB for inline outputs and 1 GiB for others; a larger value is INVALID_SPEC', async () => {
  const MiB = 1024 * 1024;
  assert.equal(outputLimit({ name: 'a', uri: 'inline:', maxBytes: 64 * MiB }), 64 * MiB);
  assert.throws(() => outputLimit({ name: 'a', uri: 'inline:', maxBytes: 64 * MiB + 1 }), err => err.code === 'INVALID_SPEC');
  assert.equal(outputLimit({ name: 'a', uri: 'file:///tmp/a.png', maxBytes: 512 * MiB }), 512 * MiB);
  assert.throws(() => outputLimit({ name: 'a', uri: 'file:///tmp/a.png', maxBytes: 1024 * MiB + 1 }), err => err.code === 'INVALID_SPEC');
  assert.equal(outputLimit({ name: 'a', uri: 'inline:' }), 8 * MiB);
  // Refused before any work is done.
  const src = await redPng();
  const spec = imageSpec(src, { operations: [{ name: 'thumb', format: 'png' }] }, [{ name: 'thumb', uri: 'inline:', maxBytes: 65 * MiB }]);
  assert.equal(await code(image.run(spec, rt())), 'INVALID_SPEC');
});

test('pdf: a page that would render above the pixel limit is refused with PAGE_TOO_LARGE (422), with the largest dpi that fits', { skip: !hasPoppler && 'poppler-utils is not installed' }, async () => {
  assert.equal(PDF_LIMITS.maxPixels, 40_000_000);
  const src = await pdfFile(1, 'huge-page.pdf', [14400, 14400]);
  const err = await errorOf(pdf.run({ id: 'big', kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: uri(src) }], pdf: { op: 'renderPage', page: 1, dpi: 600 } }, rt()));
  assert.equal(err.code, 'PAGE_TOO_LARGE');
  assert.equal(err.status, 422);
  assert.match(err.message, /largest dpi that fits this page is 31/);
  assert.equal(err.details.maxDpi, 31);
});

/** The [r, g, b] of one pixel of an encoded image. */
async function pixel(buf, x, y) {
  const { data } = await (await sharp())(buf).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return [data[0], data[1], data[2]];
}

test('input: findInput returns a named input; a stdin job without one reads rt.stdinPath', async () => {
  const src = await redPng('stdin-lookup.png');
  const spec = { id: 'lookup', kind: 'batch', type: 'image', inputs: [{ name: 'other', uri: uri(src) }] };
  assert.equal(findInput(spec, 'other').name, 'other');
  assert.throws(() => findInput(spec, 'source', { stdinPath: src }), { code: 'INVALID_SPEC' });
  const stdinSpec = { ...spec, inputs: [], stdin: true };
  assert.equal(findInput(stdinSpec, 'source', { stdinPath: src }).uri, uri(src));
  assert.throws(() => findInput(stdinSpec, 'source', {}), { code: 'INVALID_SPEC' });
  assert.throws(() => findInput({ ...stdinSpec, stdin: false }, 'source', { stdinPath: src }), { code: 'INVALID_SPEC' });
});

test('image: a job with stdin and no inputs reads the stdin file', async () => {
  const src = await redPng('stdin-image.png');
  const spec = { id: 'stdin-img', kind: 'batch', type: 'image', stdin: true, inputs: [], image: { operations: [{ name: 'thumb', resize: { width: 40, fit: 'inside' }, format: 'png' }] } };
  const res = await image.run(spec, rt({ stdinPath: src }));
  assert.equal(res.outputs[0].width, 40);
  assert.equal(res.outputs[0].height, 20);
});

test('image: stdin input is still subject to the input size limit', async () => {
  const src = await redPng('stdin-big.png');
  const saved = STAGE_LIMITS.maxInputBytes;
  STAGE_LIMITS.maxInputBytes = 100;
  try {
    const spec = { id: 'stdin-big', kind: 'batch', type: 'image', stdin: true, inputs: [], image: { operations: [{ name: 'a', format: 'png' }] } };
    const err = await errorOf(image.run(spec, rt({ stdinPath: src })));
    assert.equal(err.code, 'INPUT_TOO_LARGE');
    assert.equal(err.status, 413);
  } finally {
    STAGE_LIMITS.maxInputBytes = saved;
  }
});

test('image: analysis-only job (no operations) returns just the analysis output', async () => {
  const src = await redPng('analysis-only.png');
  const res = await image.run(imageSpec(src, { analysis: ['metadata', 'dominantColor'] }), rt());
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].name, 'analysis');
  assert.equal(res.outputs[0].data.metadata.width, 400);
  assert.ok(res.outputs[0].data.dominantColor.r > 200);
  const empty = await errorOf(image.run(imageSpec(src, { operations: [], analysis: [] }), rt()));
  assert.equal(empty.code, 'INVALID_SPEC');
});

test('image: resize.background fills the letterbox of a contain resize', async () => {
  const src = await redPng('letterbox.png');
  const cfg = { operations: [{ name: 'box', resize: { width: 100, height: 100, fit: 'contain', background: { r: 0, g: 0, b: 255, alpha: 1 } }, format: 'png' }] };
  const res = await image.run(imageSpec(src, cfg), rt());
  assert.equal(res.outputs[0].width, 100);
  assert.equal(res.outputs[0].height, 100);
  const buf = Buffer.from(res.outputs[0].base64, 'base64');
  assert.deepEqual(await pixel(buf, 50, 5), [0, 0, 255], 'top band is the background');
  assert.deepEqual(await pixel(buf, 50, 50), [255, 0, 0], 'centre is the image');
});

test('image: an invalid resize.background is INVALID_SPEC', async () => {
  const src = await redPng();
  const bad = [
    { r: 0, g: 0 },
    { r: 256, g: 0, b: 0 },
    { r: 0.5, g: 0, b: 0 },
    { r: 0, g: 0, b: 0, alpha: 2 },
    { r: 0, g: 0, b: 0, alpha: 'half' },
    'black',
  ];
  for (const background of bad) {
    const cfg = { operations: [{ name: 'a', resize: { width: 10, fit: 'contain', background }, format: 'png' }] };
    assert.equal(await code(image.run(imageSpec(src, cfg), rt())), 'INVALID_SPEC', JSON.stringify(background));
  }
});
