import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { JobManager, createFleet } from '../src/index.js';
import { close, createApiHandler, listen } from '../src/server.js';
import { fakeExecutor, fakeSpec, tempDir } from './helpers.js';

let tmp;
before(async () => {
  tmp = await tempDir();
});
after(() => tmp.cleanup());

/** A remote with a job API; it counts the jobs it was given. */
async function remote(name) {
  const fake = fakeExecutor();
  const manager = new JobManager({ workRoot: join(tmp.dir, name), executors: { fake: fake.executor }, progressIntervalMs: 0 });
  const seen = [];
  const backend = {
    submit: s => {
      seen.push(s.id);
      return manager.submit(s);
    },
    get: id => manager.get(id),
    list: () => manager.list(),
    cancel: id => manager.cancel(id),
    writeStdin: (id, d) => manager.writeStdin(id, d),
    subscribe: (id, a, fn) => manager.subscribe(id, a, fn),
    capabilities: () => ({ role: name }),
  };
  const { server, url } = await listen(createApiHandler({ backend, token: 'tok' }));
  return { url, seen, fake, stop: async () => { await manager.close(); await close(server); } };
}

test('a job goes to the first reachable URL in the list', async () => {
  const b = await remote('second');
  const fleet = createFleet({ url: ['http://127.0.0.1:9', b.url], token: 'tok', fallback: 'none' });
  try {
    const job = await fleet.submit(fakeSpec('failover-first'));
    assert.equal(job.where, 'remote');
    assert.deepEqual(b.seen, [job.id]);
    assert.equal(fleet.mode, 'remote');
  } finally {
    await fleet.close();
    await b.stop();
  }
});

test('a 503 from the primary moves the job on; a 401 does not', async () => {
  // A primary that is up but full: every submit answers 503.
  const busy = await listen((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"error":{"code":"QUEUE_FULL","message":"busy"}}');
  });
  const b = await remote('backup');
  const client = createFleet({ url: [busy.url, b.url], token: 'tok', fallback: 'none' });
  try {
    const job = await client.submit(fakeSpec('failover-503'));
    assert.equal(job.where, 'remote');
    assert.deepEqual(b.seen, [job.id]);
  } finally {
    await client.close();
    await close(busy.server);
    await b.stop();
  }
  const a2 = await remote('wrong-token');
  const b2 = await remote('never');
  const strict = createFleet({ url: [a2.url, b2.url], token: 'nope', fallback: 'none' });
  try {
    await assert.rejects(strict.submit(fakeSpec('failover-401')), { status: 401 });
    assert.equal(b2.seen.length, 0, 'a wrong token is an answer, not an outage');
  } finally {
    await strict.close();
    await a2.stop();
    await b2.stop();
  }
});

test('with no URL reachable the job falls back to this machine, or surfaces the error', async () => {
  const fake = fakeExecutor();
  const local = createFleet({ url: ['http://127.0.0.1:9', 'http://127.0.0.1:10'], local: { workRoot: join(tmp.dir, 'fb-list'), executors: { fake: fake.executor } } });
  try {
    const job = await local.submit(fakeSpec('failover-local'));
    assert.equal(job.where, 'local');
  } finally {
    await local.close();
  }
  const none = createFleet({ url: ['http://127.0.0.1:9', 'http://127.0.0.1:10'], fallback: 'none' });
  await assert.rejects(none.submit(fakeSpec('failover-none')));
});
