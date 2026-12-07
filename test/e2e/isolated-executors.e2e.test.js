// The fffleet-executors image and pdf jobs, run by a real worker bin with FFFLEET_EXECUTORS (isolated: one child per job).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createFleet } from 'fffleet';
import { ORCHESTRATOR_BIN, WORKER_BIN, api, startBin, tempDir, waitFor } from '../helpers/index.js';

const exec = promisify(execFile);
// The PDF test needs poppler-utils on the worker; without it the test is skipped (the unit tests say the same).
const hasPoppler = await exec('pdfinfo', ['-v']).then(() => true, err => err.code !== 'ENOENT');
const TOKEN = 'client-secret';
const WORKER_TOKEN = 'worker-secret';
let tmp, orchestrator, worker, fleet, png, pdfPath;

before(async () => {
  tmp = await tempDir();
  // A 300x150 red PNG and a one-page PDF, made here so the test has no binary fixtures.
  const sharp = (await import('sharp')).default;
  png = join(tmp.dir, 'source.png');
  await sharp({ create: { width: 300, height: 150, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toFile(png);
  pdfPath = join(tmp.dir, 'one.pdf');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'];
  let out = '%PDF-1.4\n';
  const offs = objs.map((o, i) => { const at = Buffer.byteLength(out); out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 4\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await writeFile(pdfPath, out);

  orchestrator = await startBin(ORCHESTRATOR_BIN, { FFFLEET_TOKEN: TOKEN, FFFLEET_WORKER_TOKEN: WORKER_TOKEN });
  worker = await startBin(WORKER_BIN, {
    FFFLEET_WORKER_ID: 'media-test-worker',
    FFFLEET_ORCHESTRATOR_URL: orchestrator.url,
    FFFLEET_WORKER_TOKEN: WORKER_TOKEN,
    FFFLEET_HEARTBEAT_MS: '300',
    FFFLEET_WORK_DIR: join(tmp.dir, 'work'),
    FFFLEET_EXECUTORS: 'fffleet-executors',
  });
  await waitFor(async () => (await api(`${orchestrator.url}/v1/workers`, { token: TOKEN })).body?.workers?.length === 1, { message: 'the worker to register' });
  fleet = createFleet({ url: orchestrator.url, token: TOKEN, fallback: 'none' });
});

after(async () => {
  await fleet?.close();
  await worker?.stop();
  await orchestrator?.stop();
  await tmp?.cleanup();
});

test('the worker claims type:image and type:pdf', async () => {
  const caps = (await api(`${orchestrator.url}/v1/capabilities`, { token: TOKEN })).body.capabilities;
  assert.ok(caps.includes('type:image'), caps.join());
  assert.ok(caps.includes('type:pdf'), caps.join());
});

test('an image job runs isolated and returns its WebP inline', async () => {
  const job = await fleet.submit({
    id: 'img-e2e-1',
    kind: 'batch',
    type: 'image',
    inputs: [{ name: 'source', uri: pathToFileURL(png).href }],
    image: { operations: [{ name: 'thumb', resize: { width: 60, fit: 'inside' }, format: 'webp' }] },
  });
  const done = await job.done;
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const out = done.outputs[0];
  assert.equal(out.name, 'thumb');
  assert.equal(out.width, 60);
  assert.equal(out.height, 30);
  assert.ok(out.base64.length > 0);
});

test('a pdf job reports the page count', { skip: !hasPoppler && 'poppler-utils is not installed' }, async () => {
  const job = await fleet.submit({
    id: 'pdf-e2e-1',
    kind: 'batch',
    type: 'pdf',
    inputs: [{ name: 'document', uri: pathToFileURL(pdfPath).href }],
    pdf: { op: 'pageCount' },
  });
  const done = await job.done;
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.outputs[0].data.pageCount, 1);
});

test('an invalid image spec fails its job with INVALID_SPEC and the worker keeps serving', async () => {
  const bad = await fleet.submit({ id: 'img-e2e-bad', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: pathToFileURL(png).href }], image: { operations: [] } });
  const done = await bad.done;
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'INVALID_SPEC');
  const ok = await fleet.submit({ id: 'img-e2e-after', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: pathToFileURL(png).href }], image: { operations: [{ name: 'a', format: 'png' }] } });
  assert.equal((await ok.done).state, 'succeeded');
});

test('an image job over stdin, through the worker, returns its WebP inline', async () => {
  const job = await fleet.submit({
    id: 'img-e2e-stdin',
    kind: 'batch',
    type: 'image',
    stdin: true,
    inputs: [],
    image: { operations: [{ name: 'thumb', resize: { width: 60, fit: 'inside' }, format: 'webp' }] },
  });
  await waitFor(() => job.state === 'running', { message: 'the stdin job to run' });
  await job.write(await readFile(png));
  await job.endStdin();
  const done = await job.done;
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.outputs[0].width, 60);
  assert.equal(done.outputs[0].height, 30);
  assert.ok(done.outputs[0].base64.length > 0);
});

test('an analysis-only image job returns the metadata and the worker keeps serving', async () => {
  const job = await fleet.submit({ id: 'img-e2e-analysis', kind: 'batch', type: 'image', inputs: [{ name: 'source', uri: pathToFileURL(png).href }], image: { analysis: ['metadata'] } });
  const done = await job.done;
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.outputs.length, 1);
  assert.equal(done.outputs[0].data.metadata.width, 300);
});
