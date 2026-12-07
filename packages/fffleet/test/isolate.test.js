import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JobManager } from '../src/index.js';
import { childEnv, isolatedExecutor } from '../src/isolate.js';
import { collect, fakeSpec, tempDir, until } from './helpers.js';

const tmp = await tempDir();
after(() => tmp.cleanup());

const fixture = name => pathToFileURL(fileURLToPath(new URL(`./fixtures/isolate/${name}.js`, import.meta.url))).href;
const CHILD = fileURLToPath(new URL('../src/isolate-child.js', import.meta.url));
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
      'iso-env': { isolate: true, module: fixture('env') },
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

test('the child gets a reduced environment: secrets stay out, allow-listed names come in', async () => {
  const saved = { ...process.env };
  process.env.FFFLEET_TOKEN = 'worker-token';
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret';
  process.env.FFFLEET_TEST_ALLOWED = 'yes';
  try {
    const exec = isolatedExecutor({ type: 'iso-env', isolate: true, module: fixture('env'), env: ['FFFLEET_TEST_ALLOWED'] }, {});
    const rt = { workDir: tmp.dir, signal: new AbortController().signal, setState() {}, progress() {}, stderr() {}, transfer() {} };
    const { keys } = await exec({ id: 'env-1' }, rt);
    assert.ok(!keys.includes('FFFLEET_TOKEN'), 'worker token must not reach the child');
    assert.ok(!keys.includes('AWS_SECRET_ACCESS_KEY'), 'cloud keys must not reach the child');
    assert.ok(keys.includes('FFFLEET_TEST_ALLOWED'), 'an allow-listed name must reach the child');
    assert.ok(keys.some(k => k.toUpperCase() === 'PATH'), 'PATH must reach the child');
  } finally {
    for (const k of ['FFFLEET_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'FFFLEET_TEST_ALLOWED']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('childEnv keeps system and VIPS_ variables and the allow-listed names, and drops everything else', () => {
  const env = {
    PATH: '/bin', Path: 'C:\\bin', HOME: '/home/w', LC_ALL: 'fi_FI.UTF-8', TZ: 'UTC', VIPS_CONCURRENCY: '1',
    FFFLEET_TOKEN: 't', FFFLEET_ENROLL_TOKEN: 'e', AWS_SECRET_ACCESS_KEY: 'k', OIDC_CLIENT_SECRET: 's', MY_EXTRA: 'x', UNSET: undefined,
  };
  assert.deepEqual(Object.keys(childEnv(env, ['my_extra'])).sort(), ['HOME', 'LC_ALL', 'MY_EXTRA', 'PATH', 'Path', 'TZ', 'VIPS_CONCURRENCY']);
  assert.deepEqual(childEnv({ FFFLEET_TOKEN: 't' }), {});
});

test('a child whose worker disconnects stops and exits', async () => {
  const child = fork(CHILD, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'json', env: childEnv(process.env) });
  child.stderr.resume();
  const exited = once(child, 'exit');
  const started = once(child, 'message');
  child.send({ t: 'start', type: 'iso-hang', module: fixture('hang'), spec: { id: 'orphan' }, workDir: tmp.dir, ffmpegPath: null, s3: null });
  await started;
  const at = Date.now();
  child.disconnect();
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(timer);
  assert.ok(Date.now() - at < 5000, 'the child must exit soon after its worker disconnects');
});

test('the spec timeoutMs wins over the descriptor timeoutMs; the descriptor one applies only without a spec one', async () => {
  const m = manager({ 'iso-slow': { isolate: true, module: fixture('slow'), timeoutMs: 200 } });
  const ok = (await run(m, { ...isoSpec('slow-spec', 'iso-slow'), timeoutMs: 5000 }).done).at(-1);
  assert.equal(ok.state, 'succeeded');
  const cut = (await run(m, isoSpec('slow-desc', 'iso-slow')).done).at(-1);
  assert.equal(cut.state, 'failed');
  assert.equal(cut.error.code, 'TIMEOUT');
  await m.close();
});

test('a descriptor without a module, or with a relative path, is refused', () => {
  assert.throws(() => new JobManager({ executors: { x: { isolate: true } } }), /needs a module/);
  assert.throws(() => new JobManager({ executors: { x: { isolate: true, module: './rel.js' } } }), /file: URL/);
  assert.throws(() => new JobManager({ executors: { x: { isolate: true, module: fixture('ok'), memoryMb: 1 } } }), /memoryMb/);
  assert.throws(() => new JobManager({ executors: { x: { isolate: true, module: fixture('ok'), env: ['bad name'] } } }), /env must be/);
});
