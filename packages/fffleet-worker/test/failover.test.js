import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { close, listen } from 'fffleet/server';
import { createWorker } from '../src/worker.js';

const dirs = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

/** A stand-in orchestrator. `up` = false makes it answer 503 to everything, like an unreachable one behind a proxy. */
async function orchestrator() {
  const o = { up: true, registers: 0, keys: 0 };
  o.server = (await listen((req, res) => {
    if (!o.up) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (req.url === '/v1/auth/keys') {
      o.keys++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"keys":[]}');
    }
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      o.registers++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  })).server;
  o.url = `http://127.0.0.1:${o.server.address().port}`;
  o.stop = () => close(o.server);
  return o;
}

async function workerFor(urls, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fffleet-failover-'));
  dirs.push(dir);
  const logs = [];
  const w = createWorker({
    id: 'fo-worker', port: 0, host: '127.0.0.1', workRoot: join(dir, 'work'), orchestratorUrl: urls,
    heartbeatMs: 20, failoverAfterBeats: 2, returnAfterMs: 150, log: m => logs.push(m), ...extra,
  });
  return { w, logs };
}

test('registers with the first orchestrator that answers, fails over after missed beats and returns to the primary', async () => {
  const primary = await orchestrator();
  const backup = await orchestrator();
  const { w, logs } = await workerFor([primary.url, backup.url]);
  try {
    await w.start();
    await until(() => primary.registers >= 2);
    assert.equal(backup.registers, 0, 'the primary takes the worker while it answers');

    primary.up = false;
    await until(() => backup.registers >= 1);
    assert.ok(logs.some(l => l.includes('failing over to')), 'the switch is logged');

    primary.up = true;
    const before = primary.registers;
    await until(() => primary.registers > before + 1);
    const backupAtReturn = backup.registers;
    await until(() => logs.some(l => l.includes('returning to it')));
    // After the return the backup gets no more heartbeats (it drops the worker after its heartbeat timeout).
    const settled = backup.registers;
    await new Promise(r => setTimeout(r, 200));
    assert.ok(backupAtReturn >= 1);
    assert.equal(backup.registers, settled, 'no heartbeats to the fallback after returning');
  } finally {
    await w.stop();
    await primary.stop();
    await backup.stop();
  }
});

test('the primary must answer for returnAfterMs before the worker goes back (hysteresis)', async () => {
  const primary = await orchestrator();
  const backup = await orchestrator();
  const { w, logs } = await workerFor([primary.url, backup.url], { returnAfterMs: 60000 });
  try {
    await w.start();
    primary.up = false;
    await until(() => backup.registers >= 1);
    primary.up = true;
    await until(() => primary.keys >= 3);
    assert.ok(!logs.some(l => l.includes('returning to it')), 'no return inside the hold-down');
    const before = backup.registers;
    await until(() => backup.registers > before + 1);
  } finally {
    await w.stop();
    await primary.stop();
    await backup.stop();
  }
});

test('a worker starts on the first answering orchestrator when the primary is down at boot', async () => {
  const primary = await orchestrator();
  const backup = await orchestrator();
  primary.up = false;
  const { w } = await workerFor([primary.url, backup.url]);
  try {
    await w.start();
    assert.equal(backup.registers, 1);
    assert.equal(primary.registers, 0);
  } finally {
    await w.stop();
    await primary.stop();
    await backup.stop();
  }
});

test('an orchestrator list with a tunnel needs at least one URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fffleet-failover-'));
  dirs.push(dir);
  assert.throws(() => createWorker({ tunnel: { enrollToken: 't', stateDir: dir }, orchestratorUrl: [] }), /needs orchestratorUrl/);
  assert.throws(() => createWorker({ orchestratorUrl: ['http://x'], failoverAfterBeats: 0 }), /failoverAfterBeats/);
});
