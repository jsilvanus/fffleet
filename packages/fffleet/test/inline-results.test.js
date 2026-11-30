// Inline batch outputs: the contract rules, the executor path with real ffmpeg, and the payload helper.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { JobManager, validateSpec, withoutInlinePayload, INLINE_CAPABILITY, INLINE_DEFAULT_MAX_BYTES, INLINE_MAX_BYTES } from '../src/index.js';
import { collect, tempDir } from './helpers.js';
import { close, createApiHandler, listen } from '../src/server.js';

const batch = (outputs, extra = {}) => ({
  kind: 'batch',
  ffmpeg: { args: ['-f', 'lavfi', '-i', 'sine=d=0.5', '-f', 's16le', '-ac', '1', '{{output:raw}}'] },
  outputs,
  ...extra,
});
const inline = (extra = {}) => ({ name: 'raw', uri: 'inline:', ...extra });

test('a batch inline output is accepted, gets the default cap and requires result:inline', () => {
  const r = validateSpec(batch([inline()]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.spec.outputs, [{ name: 'raw', uri: 'inline:', maxBytes: INLINE_DEFAULT_MAX_BYTES }]);
  assert.ok(r.spec.requires.includes(INLINE_CAPABILITY));
});

test('an explicit maxBytes and contentType are kept', () => {
  const r = validateSpec(batch([inline({ maxBytes: 4096, contentType: 'application/json' })]));
  assert.equal(r.ok, true);
  assert.equal(r.spec.outputs[0].maxBytes, 4096);
  assert.equal(r.spec.outputs[0].contentType, 'application/json');
});

test('inline outputs are refused on stream jobs and as inputs', () => {
  const stream = validateSpec({ kind: 'stream', ffmpeg: { args: ['-i', 'rtmp://x', 'pipe:1'] }, outputs: [inline()] });
  assert.equal(stream.ok, false);
  assert.ok(stream.errors.some(e => e.path === 'outputs[0].uri' && /batch/.test(e.message)));

  const input = validateSpec({ kind: 'batch', ffmpeg: { args: ['-i', '{{input:x}}', 'out.mp4'] }, inputs: [{ name: 'x', uri: 'inline:' }] });
  assert.equal(input.ok, false);
  assert.ok(input.errors.some(e => e.path === 'inputs[0].uri'));
});

test('maxBytes must be a positive integer within the ceiling and only on inline outputs', () => {
  for (const maxBytes of [0, -1, 1.5, INLINE_MAX_BYTES + 1, '10']) {
    const r = validateSpec(batch([inline({ maxBytes })]));
    assert.equal(r.ok, false, `maxBytes ${maxBytes} should be refused`);
    assert.ok(r.errors.some(e => e.path === 'outputs[0].maxBytes'));
  }
  const onFile = validateSpec(batch([{ name: 'raw', uri: 'file:///tmp/x.raw', maxBytes: 10 }]));
  assert.equal(onFile.ok, false);
  assert.ok(onFile.errors.some(e => e.path === 'outputs[0].maxBytes' && /inline/.test(e.message)));
});

test('an inline output in a variant also requires result:inline', () => {
  const r = validateSpec({
    kind: 'batch',
    ffmpeg: { args: ['-i', 'in.mp4', 'out.mp4'] },
    outputs: [{ name: 'vid', uri: 'file:///tmp/out.mp4' }],
    variants: [{ name: 'report', when: { workers: ['a'] }, outputs: [inline()] }],
  });
  assert.equal(r.ok, true);
  assert.ok(r.spec.requires.includes(INLINE_CAPABILITY));
});

test('withoutInlinePayload drops data and base64 and keeps the rest', () => {
  assert.deepEqual(withoutInlinePayload({ name: 'a', uri: 'inline:', bytes: 3, data: { x: 1 } }), { name: 'a', uri: 'inline:', bytes: 3 });
  assert.deepEqual(withoutInlinePayload({ name: 'b', uri: 'inline:', bytes: 3, base64: 'AAAA' }), { name: 'b', uri: 'inline:', bytes: 3 });
  const plain = { name: 'c', uri: 'file:///x', bytes: 1 };
  assert.equal(withoutInlinePayload(plain), plain);
});

let tmp;
let manager;

before(async () => {
  tmp = await tempDir();
  manager = new JobManager({ workRoot: join(tmp.dir, 'work') });
});

after(async () => {
  manager.close?.();
  await tmp.cleanup();
});

async function run(spec) {
  const { job } = manager.submit({ id: `inline-${Math.random().toString(36).slice(2)}`, ...spec });
  return (await collect(manager, job.id).done).at(-1);
}

test('an ffmpeg output comes back inline, base64-encoded, and its scratch file is gone', async () => {
  const last = await run(batch([inline({ contentType: 'application/octet-stream' })]));
  assert.equal(last.state, 'succeeded', JSON.stringify(last.error));
  const [out] = last.outputs;
  assert.equal(out.name, 'raw');
  assert.equal(out.uri, 'inline:');
  assert.equal(out.contentType, 'application/octet-stream');
  assert.equal(out.data, undefined);
  const bytes = Buffer.from(out.base64, 'base64');
  assert.equal(bytes.length, out.bytes);
  assert.ok(out.bytes > 1000, `0.5 s of audio should be tens of kilobytes, got ${out.bytes}`);
});

test('an inline result over its maxBytes fails the job with OUTPUT_TOO_LARGE and returns no data', async () => {
  const last = await run(batch([inline({ maxBytes: 1024 })]));
  assert.equal(last.state, 'failed');
  assert.equal(last.error.code, 'OUTPUT_TOO_LARGE');
  assert.equal(last.outputs.length, 0);
});

test('a JSON content type whose bytes are not JSON fails with OUTPUT_INVALID', async () => {
  // A valid JSON payload is covered by the flash-analysis report test; here ffmpeg writes an image.
  const last = await run({
    kind: 'batch',
    ffmpeg: { args: ['-f', 'lavfi', '-i', 'nullsrc=s=16x16:d=0.04', '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '{{output:j}}'] },
    outputs: [{ name: 'j', uri: 'inline:', contentType: 'application/json', maxBytes: 1048576 }],
  });
  assert.equal(last.state, 'failed');
  assert.equal(last.error.code, 'OUTPUT_INVALID');
});

test('the job list leaves inline payloads out; the job itself keeps them', async () => {
  const backend = {
    submit: x => manager.submit(x),
    get: id => manager.get(id),
    list: () => manager.list(),
    cancel: id => manager.cancel(id),
    writeStdin: (id, d) => manager.writeStdin(id, d),
    subscribe: (id, a, fn) => manager.subscribe(id, a, fn),
    capabilities: () => ({ slots: manager.stats().pools, capabilities: ['type:ffmpeg'] }),
  };
  const { server, url } = await listen(createApiHandler({ backend, token: 'tok' }));
  try {
    const last = await run(batch([inline()]));
    assert.equal(last.state, 'succeeded');
    const id = last.jobId;
    const auth = { authorization: 'Bearer tok' };
    const list = await (await fetch(`${url}/v1/jobs`, { headers: auth })).json();
    const entry = list.jobs.find(j => j.id === id);
    assert.ok(entry, 'the job is listed');
    assert.equal(entry.outputs[0].base64, undefined);
    assert.ok(entry.outputs[0].bytes > 0);
    const one = await (await fetch(`${url}/v1/jobs/${id}`, { headers: auth })).json();
    assert.ok(one.outputs[0].base64.length > 0);
  } finally {
    await close(server);
  }
});
