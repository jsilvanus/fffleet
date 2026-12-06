import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JobManager } from '../src/index.js';
import { collect, fakeSpec, tempDir, until } from './helpers.js';

const tmp = await tempDir();
after(() => tmp.cleanup());

const fixture = name => pathToFileURL(fileURLToPath(new URL(`./fixtures/isolate/${name}.js`, import.meta.url))).href;
// True while the process runs; a zombie (exited, not yet reaped) counts as gone.
const alive = pid => {
  if (process.platform === 'win32') {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
};

function manager(extra = {}, opts = {}) {
  return new JobManager({
    workRoot: join(tmp.dir, 'work'),
    slots: { default: 2 },
    executors: {
      'iso-ok': { isolate: true, module: fixture('ok') },
      'iso-crash': { isolate: true, module: fixture('crash') },
      'iso-hang': { isolate: true, module: fixture('hang') },
      'iso-hungry': { isolate: true, module: fixture('hungry'), memoryMb: 32 },
      ...extra,
    },
    ...opts,
  });
}

const isoSpec = (id, type, extra = {}) => ({ ...fakeSpec(id, extra), type });
// Submits and returns the job's event collector.
const run = (m, spec) => { m.submit(spec); return collect(m, spec.id); };

test('an isolated executor runs in a child and its job succeeds', async () => {
  const m = manager();
  const events = await run(m, isoSpec('ok-1', 'iso-ok', { payload: 7 })).done;
  assert.equal(events.at(-1).state, 'succeeded');
  assert.equal(m.jobs.get('ok-1').state, 'succeeded');
  await m.close();
});

test('a crashing isolated executor fails only its job; the manager keeps running', async () => {
  const m = manager();
  const events = await run(m, isoSpec('crash-1', 'iso-crash')).done;
  const last = events.at(-1);
  assert.equal(last.state, 'failed');
  assert.equal(last.error.code, 'EXECUTOR_CRASHED');
  assert.match(last.error.message, /exited unexpectedly \(code 3/);
  // The worker is still usable afterwards.
  assert.equal((await run(m, isoSpec('ok-after-crash', 'iso-ok')).done).at(-1).state, 'succeeded');
  await m.close();
});

test('an out-of-memory isolated executor fails with EXECUTOR_OUT_OF_MEMORY', async () => {
  const m = manager();
  const last = (await run(m, isoSpec('oom-1', 'iso-hungry')).done).at(-1);
  assert.equal(last.state, 'failed');
  assert.equal(last.error.code, 'EXECUTOR_OUT_OF_MEMORY');
  await m.close();
});

test('a timeout kills the child and fails the job with TIMEOUT', async () => {
  const m = manager();
  const started = Date.now();
  const last = (await run(m, { ...isoSpec('hang-timeout', 'iso-hang'), timeoutMs: 300 }).done).at(-1);
  assert.equal(last.state, 'failed');
  assert.equal(last.error.code, 'TIMEOUT');
  assert.ok(Date.now() - started < 4000, 'the job must end at the timeout, not at the kill grace period');
  await m.close();
});

test('cancelling a hanging isolated job kills its child', async () => {
  const m = manager();
  const { done } = run(m, isoSpec('hang-cancel', 'iso-hang'));
  await until(() => m.jobs.get('hang-cancel')?.run?.pid, { message: 'child pid' });
  const pid = m.jobs.get('hang-cancel').run.pid;
  assert.ok(alive(pid));
  m.cancel('hang-cancel');
  const last = (await done).at(-1);
  assert.equal(last.state, 'cancelled');
  await until(() => !alive(pid), { message: 'child to exit' });
  await m.close();
});

test('a descriptor without a module, or with a relative path, is refused', () => {
  assert.throws(() => new JobManager({ executors: { x: { isolate: true } } }), /needs a module/);
  assert.throws(() => new JobManager({ executors: { x: { isolate: true, module: './rel.js' } } }), /file: URL/);
  assert.throws(() => new JobManager({ executors: { x: { isolate: true, module: fixture('ok'), memoryMb: 1 } } }), /memoryMb/);
});
