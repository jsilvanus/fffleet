// Tokens from an external issuer: submitters, workers that register with their own client, and the
// orchestrator calling workers with a dispatch token it mints itself.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFleet, createTokenProvider } from 'fffleet';
import { createWorker } from 'fffleet-worker';
import { createOrchestrator } from '../src/orchestrator.js';
import { startIssuer } from '../../fffleet/test/fake-issuer.js';

const ORCH = 'https://fleet.example/orchestrator';
const WORKERS = 'https://fleet.example/workers';
let tmp;
let issuer;
const cleanups = [];

before(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'fffleet-oidc-'));
  issuer = await startIssuer({
    clients: {
      app: { secret: 'app-secret', scopes: ['fleet:submit'], resources: [ORCH] },
      app2: { secret: 'app2-secret', scopes: ['fleet:submit'], resources: [ORCH] },
      w1: { secret: 'w1-secret', scopes: ['fleet:work'], resources: [ORCH] },
      w2: { secret: 'w2-secret', scopes: ['fleet:work'], resources: [ORCH] },
      orch: { secret: 'orch-secret', scopes: ['fleet:dispatch'], resources: [WORKERS] },
    },
  });
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});
after(async () => {
  await issuer.close();
  await rm(tmp, { recursive: true, force: true });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
};

async function orchestrator(opts = {}) {
  const o = createOrchestrator({
    port: 0, host: '127.0.0.1', sweepMs: 50,
    oidc: {
      issuer: issuer.issuer, jwksUrl: issuer.jwksUrl, audience: ORCH,
      dispatch: { tokenUrl: issuer.tokenUrl, clientId: 'orch', clientSecret: 'orch-secret', resource: WORKERS },
    },
    ...opts,
  });
  await o.start();
  cleanups.push(() => o.stop());
  return o;
}

/** A worker that accepts only dispatch tokens for its audience and registers with its own issuer client. */
async function worker(o, id, { clientId = id, secret = `${id}-secret`, ...opts } = {}) {
  const executor = (spec, rt) => new Promise(resolve => { rt.setState('running'); setTimeout(() => resolve({ exitCode: 0, outputs: [] }), 20); });
  const w = createWorker({
    id, port: 0, host: '127.0.0.1', workRoot: join(tmp, id), slots: { default: 1 },
    oidc: { issuer: issuer.issuer, jwksUrl: issuer.jwksUrl, audience: WORKERS },
    orchestratorUrl: o.url,
    orchestratorToken: createTokenProvider({ tokenUrl: issuer.tokenUrl, resource: ORCH, clientId, clientSecret: secret, scope: 'fleet:work' }),
    heartbeatMs: 50, progressIntervalMs: 0, executors: { fake: executor }, ...opts,
  });
  await w.start();
  cleanups.push(() => w.stop());
  return w;
}

const app = (o, clientId = 'app') => {
  const fleet = createFleet({ url: o.url, tokenUrl: issuer.tokenUrl, tokenResource: ORCH, clientId, clientSecret: `${clientId}-secret`, fallback: 'none' });
  cleanups.push(() => fleet.close());
  return fleet;
};
const fakeJob = (id, extra = {}) => ({ id, kind: 'batch', type: 'fake', ...extra });
const tokenFor = async (clientId, { scope, resource = ORCH } = {}) =>
  createTokenProvider({ tokenUrl: issuer.tokenUrl, resource, clientId, clientSecret: `${clientId}-secret`, scope }).get();
const call = async (o, path, { method = 'GET', body, token } = {}) => {
  const res = await fetch(o.url + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

test('an app submits with an issuer token, a worker joins with its own client, the orchestrator dispatches with its minted token', async () => {
  const o = await orchestrator();
  await worker(o, 'w1');
  await until(() => o.workers.has('w1'));
  // No long-lived secret was stored for the worker: it is called with the dispatch token.
  assert.equal(o.workers.get('w1').token, null);
  const job = await app(o).submit(fakeJob('j1'));
  const snap = await job.done;
  assert.equal(snap.state, 'succeeded');
  assert.equal(snap.workerId, 'w1');
  assert.equal(snap.owner, 'app', 'owner is the issuer client id');
});

test('roles are separate: a submit token cannot register, a work token cannot submit, no token cannot do either', async () => {
  const o = await orchestrator();
  const register = (token, id = 'w1') => call(o, '/v1/workers/register', { method: 'POST', token, body: { id, url: 'http://127.0.0.1:1' } });
  assert.equal((await register(await tokenFor('app', { scope: 'fleet:submit' }))).status, 401, 'submit token');
  assert.equal((await register(null)).status, 401, 'no token');
  assert.equal((await register(await tokenFor('w1', { scope: 'fleet:work' }), 'someone-else')).status, 401, 'id must match the token subject');
  assert.equal((await register(await tokenFor('w1', { scope: 'fleet:work' }))).status, 200);
  assert.equal((await call(o, '/v1/jobs', { method: 'POST', token: await tokenFor('w2', { scope: 'fleet:work' }), body: fakeJob('x') })).status, 403, 'work token cannot submit');
  assert.equal((await call(o, '/v1/jobs', { token: null })).status, 401);
});

test('a worker id prefix lets one client register several workers of one host', async () => {
  const o = await orchestrator({
    oidc: { issuer: issuer.issuer, jwksUrl: issuer.jwksUrl, audience: ORCH, workerIdPrefix: 'w1-', dispatch: { tokenUrl: issuer.tokenUrl, clientId: 'orch', clientSecret: 'orch-secret', resource: WORKERS } },
  });
  const token = await tokenFor('w1', { scope: 'fleet:work' });
  const reg = id => call(o, '/v1/workers/register', { method: 'POST', token, body: { id, url: 'http://127.0.0.1:1' } });
  assert.equal((await reg('w1-a')).status, 200);
  assert.equal((await reg('w1-b')).status, 200);
  assert.equal((await reg('w2-a')).status, 401);
});

test('tokens are bound to their audience: a worker-audience token means nothing on the orchestrator', async () => {
  const o = await orchestrator();
  const wrongAudience = await tokenFor('orch', { scope: 'fleet:dispatch', resource: WORKERS });
  assert.equal((await call(o, '/v1/jobs', { token: wrongAudience })).status, 401);
  assert.equal((await call(o, '/v1/workers/register', { method: 'POST', token: wrongAudience, body: { id: 'orch', url: 'http://127.0.0.1:1' } })).status, 401);
});

test('a worker refuses a call that does not carry a dispatch token for it', async () => {
  const o = await orchestrator();
  const w = await worker(o, 'w1');
  await until(() => o.workers.has('w1'));
  const direct = async token => (await fetch(`${w.url}/v1/jobs`, { headers: token ? { authorization: `Bearer ${token}` } : {} })).status;
  assert.equal(await direct(null), 401);
  assert.equal(await direct(await tokenFor('app', { scope: 'fleet:submit' })), 401, 'orchestrator-audience token');
  const dispatch = await tokenFor('orch', { scope: 'fleet:dispatch', resource: WORKERS });
  assert.equal(await direct(dispatch), 200);
});

test('jobs of different issuer clients stay apart', async () => {
  const o = await orchestrator();
  await worker(o, 'w1');
  await until(() => o.workers.has('w1'));
  await (await app(o, 'app').submit(fakeJob('mine'))).done;
  const other = await tokenFor('app2', { scope: 'fleet:submit' });
  assert.equal((await call(o, '/v1/jobs/mine', { token: other })).status, 404);
  assert.equal((await call(o, '/v1/jobs/mine', { token: await tokenFor('app', { scope: 'fleet:submit' }) })).status, 200);
});

test('the legacy shared worker token and static token keep working beside the issuer', async () => {
  const o = await orchestrator({ token: 'static', workerToken: 'shared' });
  const legacy = createWorker({
    id: 'legacy', port: 0, host: '127.0.0.1', token: 'shared', workRoot: join(tmp, 'legacy'), slots: { default: 1 },
    orchestratorUrl: o.url, orchestratorToken: 'shared', heartbeatMs: 50, progressIntervalMs: 0,
    executors: { fake: (spec, rt) => new Promise(resolve => { rt.setState('running'); setTimeout(() => resolve({ exitCode: 0, outputs: [] }), 20); }) },
  });
  await legacy.start();
  cleanups.push(() => legacy.stop());
  await until(() => o.workers.has('legacy'));
  assert.equal(o.workers.get('legacy').token, 'shared');
  const viaStatic = createFleet({ url: o.url, token: 'static', fallback: 'none' });
  cleanups.push(() => viaStatic.close());
  assert.equal((await (await viaStatic.submit(fakeJob('s1'))).done).state, 'succeeded');
});

test('with an issuer configured and no worker token, registration is closed to anonymous workers', async () => {
  const o = await orchestrator();
  assert.equal((await call(o, '/v1/workers/register', { method: 'POST', body: { id: 'x', url: 'http://127.0.0.1:1' } })).status, 401);
});

test('autoscaling with an issuer needs an explicit join secret', async () => {
  const scaling = { publicUrl: null, autoscale: { id: 'a', interval: 1000, scaleUpAfter: 0, idleAfter: 1000, bootTimeout: 1000, maxWorkers: 1, joinSecret: null }, pools: [{ id: 'p', provider: 'hetzner' }] };
  const o = createOrchestrator({ port: 0, host: '127.0.0.1', scaling, oidc: { issuer: issuer.issuer, jwksUrl: issuer.jwksUrl, audience: ORCH } });
  await assert.rejects(() => o.start(), /joinSecret/);
});

test('two clients with one id (clients file and issuer) are reported once', async () => {
  const logs = [];
  const o = await orchestrator({ clients: [{ id: 'app', secretHash: 'scrypt$1$1$1$AA$AA', scopes: ['jobs'] }], log: m => logs.push(m) });
  const token = await tokenFor('app', { scope: 'fleet:submit' });
  await call(o, '/v1/jobs', { token });
  await call(o, '/v1/jobs', { token });
  assert.equal(logs.filter(m => m.includes('share jobs')).length, 1);
});
