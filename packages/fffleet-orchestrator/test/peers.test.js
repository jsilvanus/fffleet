import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createOrchestrator } from '../src/orchestrator.js';
import { createPeers, normalizePeers } from '../src/peers.js';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

const PEER_TOKEN = 'peer-token';
const job = (id, extra = {}) => ({ id, kind: 'batch', type: 'fake', inputs: [], outputs: [], ...extra });

/** A minimal stand-in for a peer orchestrator: capabilities, relayed submit, job read and cancel. */
async function fakePeer({ free = 2, capabilities = ['type:fake'] } = {}) {
  const state = { free, jobs: new Map(), relayed: [], vias: [], cancels: [] };
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${PEER_TOKEN}`) return send(401, { error: { code: 'UNAUTHORIZED' } });
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/v1/capabilities') {
      return send(200, { capabilities, slots: { default: { total: 2, used: 2 - state.free } } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/peer/jobs') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const spec = JSON.parse(raw);
      state.vias.push(req.headers['x-fffleet-via']);
      if (state.free <= 0) return send(409, { error: { code: 'PEER_FULL' } });
      state.free -= 1;
      state.relayed.push(spec.id);
      state.jobs.set(spec.id, { id: spec.id, state: 'running', polls: 0 });
      return send(201, { id: spec.id, state: 'running' });
    }
    const m = url.pathname.match(/^\/v1\/jobs\/([^/]+)$/);
    if (m) {
      const j = state.jobs.get(decodeURIComponent(m[1]));
      if (req.method === 'DELETE') {
        state.cancels.push(decodeURIComponent(m[1]));
        if (j) j.state = 'cancelled';
        return send(202, { id: decodeURIComponent(m[1]), state: 'cancelled' });
      }
      if (!j) return send(404, { error: { code: 'NOT_FOUND' } });
      if (req.method === 'GET') {
        j.polls += 1;
        if (j.state === 'running' && j.polls >= 2) j.state = 'succeeded';
        return send(200, { id: j.id, state: j.state, exitCode: j.state === 'succeeded' ? 0 : null, outputs: [] });
      }
    }
    send(404, { error: { code: 'NOT_FOUND' } });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => server.close(r)));
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}

async function orchestrator(peers) {
  const o = createOrchestrator({ port: 0, host: '127.0.0.1', token: 'client', sweepMs: 50, peers: { selfId: 'home', peers } });
  await o.start();
  cleanups.push(() => o.stop());
  return o;
}

const call = async (o, path, { method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(o.url + path, {
    method,
    headers: { authorization: 'Bearer client', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(50);
  }
}

test('peer lists are validated', () => {
  assert.deepEqual(normalizePeers([{ id: 'a', url: 'http://x/', token: 't' }]), [{ id: 'a', url: 'http://x', token: 't', audience: null }]);
  assert.throws(() => normalizePeers([{ id: 'a', url: 'ftp://x' }]), /http\(s\)/);
  assert.throws(() => normalizePeers([{ id: 'a', url: 'http://x' }, { id: 'a', url: 'http://y' }]), /listed twice/);
  assert.throws(() => createPeers({ selfId: 'bad id' }), /selfId/);
});

test('findFor picks the peer with the most free slots that matches the job', async () => {
  const calls = [];
  const caps = {
    a: { capabilities: ['type:fake', 'ffmpeg'], slots: { default: { total: 4, used: 3 } } },
    b: { capabilities: ['type:fake', 'ffmpeg', 'gpu'], slots: { default: { total: 4, used: 1 } } },
    c: { capabilities: ['type:fake'], slots: { default: { total: 4, used: 0 } } },
  };
  const fetchStub = async url => {
    const id = new URL(url).host;
    calls.push(id);
    return { ok: true, json: async () => caps[id] };
  };
  const p = createPeers({
    selfId: 'home',
    peers: [{ id: 'a', url: 'http://a' }, { id: 'b', url: 'http://b' }, { id: 'c', url: 'http://c' }],
    fetch: fetchStub,
  });
  const pick = await p.findFor(job('j1', { requires: ['gpu'] }));
  assert.equal(pick.id, 'b');
  // Second call uses the cache: no new capability reads.
  const before = calls.length;
  await p.findFor(job('j2', { requires: ['gpu'] }));
  assert.equal(calls.length, before);
});

test('a job the home cannot place is relayed to a peer with room, and followed to the end', async () => {
  const peer = await fakePeer({ free: 2 });
  const o = await orchestrator([{ id: 'peer', url: peer.url, token: PEER_TOKEN }]);
  const res = await call(o, '/v1/jobs', { method: 'POST', body: job('relay-1') });
  assert.equal(res.status, 201);
  assert.equal(res.body.workerId, 'peer:peer');
  assert.deepEqual(peer.state.relayed, ['relay-1']);
  assert.equal(peer.state.vias[0], 'home');
  await until(async () => (await call(o, '/v1/jobs/relay-1')).body.state === 'succeeded');
});

test('when no peer has room the job is queued here instead', async () => {
  const peer = await fakePeer({ free: 0 });
  const o = await orchestrator([{ id: 'peer', url: peer.url, token: PEER_TOKEN }]);
  const res = await call(o, '/v1/jobs', { method: 'POST', body: job('local-1') });
  assert.equal(res.status, 202);
  assert.equal(res.body.state, 'queued');
  assert.deepEqual(peer.state.relayed, []);
});

test('a relayed job is never relayed again: a peer refuses a job that already passed through it', async () => {
  const o = await orchestrator([]);
  const res = await call(o, '/v1/peer/jobs', { method: 'POST', body: job('loop-1'), headers: { 'x-fffleet-via': 'home' } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PEER_LOOP');
});

test('a peer takes a relayed job only when it fits now, and never queues it', async () => {
  const o = await orchestrator([]);
  const res = await call(o, '/v1/peer/jobs', { method: 'POST', body: job('nofit-1'), headers: { 'x-fffleet-via': 'other' } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PEER_FULL');
});

test('cancelling a relayed job cancels it on the peer', async () => {
  const peer = await fakePeer({ free: 2 });
  const o = await orchestrator([{ id: 'peer', url: peer.url, token: PEER_TOKEN }]);
  await call(o, '/v1/jobs', { method: 'POST', body: job('cancel-1') });
  const res = await call(o, '/v1/jobs/cancel-1', { method: 'DELETE' });
  assert.equal(res.status, 202);
  assert.deepEqual(peer.state.cancels, ['cancel-1']);
  await until(async () => (await call(o, '/v1/jobs/cancel-1')).body.state === 'cancelled');
});

test('a peer that is unreachable at submit time leaves the job queued here', async () => {
  const o = await orchestrator([{ id: 'ghost', url: 'http://127.0.0.1:1', token: PEER_TOKEN }]);
  const res = await call(o, '/v1/jobs', { method: 'POST', body: job('ghost-1') });
  assert.equal(res.status, 202);
  assert.equal(res.body.state, 'queued');
});

test('catalogue discovery turns listed services into peers', async () => {
  const { createCatalogueDiscovery } = await import('../src/peers.js');
  let asked = '';
  const discover = createCatalogueDiscovery({
    baseUrl: 'https://cat.example/',
    environment: 'staging',
    token: 'shared',
    fetch: async url => {
      asked = url;
      return { ok: true, json: async () => ({ services: [{ id: 'Fleet-Edge', endpoint_url: 'https://fleet.example' }, { id: 'no-url' }] }) };
    },
  });
  assert.deepEqual(await discover(), [{ id: 'fleet-edge', url: 'https://fleet.example', token: 'shared' }]);
  assert.match(asked, /^https:\/\/cat\.example\/api\/v1\/discovery\?type=fleet&environment=staging$/);
});

test('peer calls carry a Tunnus token minted for the peer audience, and a peer refuses another audience', async () => {
  const tokenCalls = [];
  const tunnus = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    tokenCalls.push({ scope: form.get('scope'), resource: form.get('resource'), client: form.get('client_id') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `tok-for-${form.get('resource')}`, expires_in: 3600 }));
  });
  await new Promise(r => tunnus.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => tunnus.close(r)));
  const seen = [];
  const peer = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, path: req.url });
    const good = req.headers.authorization === 'Bearer tok-for-fleet-peer-a';
    res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(good ? { workers: 0, slots: { default: { total: 2, used: 0 } }, capabilities: ['type:fake'] } : { error: { code: 'UNAUTHORIZED' } }));
  });
  await new Promise(r => peer.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => peer.close(r)));
  const url = `http://127.0.0.1:${peer.address().port}`;
  const p = createPeers({
    selfId: 'home',
    peers: [{ id: 'a', url, audience: 'fleet-peer-a' }],
    auth: { tokenUrl: `http://127.0.0.1:${tunnus.address().port}/token`, clientId: 'home-fleet', clientSecret: 'x' },
  });
  const pick = await p.findFor(job('tok-1'));
  assert.equal(pick?.id, 'a');
  assert.equal(tokenCalls[0].resource, 'fleet-peer-a');
  assert.equal(tokenCalls[0].scope, 'fleet:submit');
  assert.equal(tokenCalls[0].client, 'home-fleet');
  assert.equal(seen[0].auth, 'Bearer tok-for-fleet-peer-a');

  // A peer that expects another audience refuses the token: the relay fails and the home keeps the job.
  const wrong = createPeers({ selfId: 'home', peers: [{ id: 'a', url, audience: 'someone-else' }], auth: { tokenUrl: `http://127.0.0.1:${tunnus.address().port}/token`, clientId: 'home-fleet', clientSecret: 'x' } });
  const out = await wrong.relay(job('tok-2'), { id: 'a', url, audience: 'someone-else' }, []);
  assert.equal(out.ok, false);
  assert.equal(out.status, 401);
});
