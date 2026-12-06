import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import executorsDefault, { image, pdf } from '../src/index.js';
import { LIMITS, parseImageSpec } from '../src/image.js';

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

/** A minimal PDF with `pages` blank pages of MediaBox 612x792 points. */
function makePdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(' ')}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i++) objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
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

async function pdfFile(pages, name = `doc-${pages}.pdf`) {
  const path = join(dir, name);
  await writeFile(path, makePdf(pages));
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
